/**
 * ResumeRAG — Local Hybrid Vector + BM25 RAG Engine backed by IndexedDB
 *
 * Architecture:
 * 1. Semantic Resume Chunking (`indexResumeToVectorDB`): decomposes raw resume into discrete,
 *    zero-hallucination JSON chunks (`profile_summary`, `project`, `experience`, `behavioral_hook`).
 * 2. Hybrid Vector + Keyword Storage (`only_layers_rag_db` in IndexedDB + localStorage fallback):
 *    - Dense embeddings via Google GenAI `text-embedding-004` (when Gemini API key is configured)
 *    - Lightweight local TF-IDF / BM25 token vector for every chunk
 * 3. Sub-50ms Hybrid Top-K Retrieval (`retrieveRelevantResumeChunks`):
 *    - 70% cosine similarity on dense embeddings + 30% BM25/exact project-name & tech-stack boost
 *    - Always returns Top-K relevant chunks plus `profile_summary`
 * 4. Whisper Vocabulary Seeding (`buildWhisperVocabularyPrompt`):
 *    - Extracts exact project names & tech stack from RAG DB to seed Groq Whisper `prompt`
 */

import { GoogleGenAI } from '@google/genai';

export type ResumeChunkType =
  | 'profile_summary'
  | 'project'
  | 'experience'
  | 'behavioral_hook';

export interface ResumeChunk {
  id: string;
  type: ResumeChunkType;
  title: string;
  techStack: string[];
  content: string;
  embedding: number[] | null;
  tokens: Record<string, number>;
}

export interface RetrievedChunkResult {
  chunk: ResumeChunk;
  score: number;
  cosineScore: number;
  bm25Score: number;
  exactBoost: number;
}

export interface RAGRetrievalResult {
  chunks: ResumeChunk[];
  topMatches: RetrievedChunkResult[];
  profileSummary: ResumeChunk | null;
  matchedLabels: string[];
  latencyMs: number;
  usedEmbeddings: boolean;
}

export interface RAGIndexResult {
  chunks: ResumeChunk[];
  detectedProjects: string[];
  hasEmbeddings: boolean;
  indexedAt: number;
}

export type AnswerKnowledgeMode = 'RESUME_GROUNDED' | 'GLOBAL_TECHNICAL';

export interface ClassifiedContextResult {
  mode: AnswerKnowledgeMode;
  chunks: ResumeChunk[];
  topMatches: RetrievedChunkResult[];
  matchedLabels: string[];
  latencyMs: number;
  reason: string;
}

export const RAG_DB_NAME = 'only_layers_rag_db';
export const RAG_STORE_NAME = 'resume_chunks';
export const RAG_DB_VERSION = 1;
export const RAG_LOCALSTORAGE_FALLBACK_KEY = 'only_layers_rag_chunks_v1';
export const RAG_META_STORAGE_KEY = 'only_layers_rag_meta_v1';

const GROQ_KEY_PRIMARY = 'only_layers_groq_api_key';
const GROQ_KEY_LEGACY = 'groq_api_key';
const GEMINI_KEY_PRIMARY = 'only_layers_gemini_api_key';
const GEMINI_KEY_LEGACY = 'gemini_api_key';
const DETECTED_PROJECTS_KEY = 'only_layers_detected_projects';

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'where',
  'what', 'which', 'who', 'whom', 'whose', 'why', 'how', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'could', 'should', 'can', 'may', 'might', 'shall', 'must',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'from', 'by', 'as', 'into',
  'about', 'over', 'after', 'before', 'between', 'through', 'during', 'above',
  'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them', 'their', 'we',
  'our', 'you', 'your', 'i', 'me', 'my', 'he', 'she', 'his', 'her', 'so', 'not',
  'no', 'yes', 'just', 'like', 'more', 'most', 'some', 'any', 'all', 'each',
  'very', 'also', 'too', 'only', 'than', 'such', 'up', 'out', 'use', 'used',
  'using', 'tell', 'explain', 'describe', 'walk', 'talk', 'project', 'work',
]);

const BEHAVIORAL_QUESTION_CUES =
  /\b(?:conflict|disagree|disagreement|challenge|difficult|hardest|bug|debug|debugging|failure|failed|mistake|trade-?off|bottleneck|latency|scale|scaling|incident|outage|pressure|deadline|ownership|feedback|team|teammate|manager|mentor|proud|regret|situation|star|time when|tell me about a time)\b/i;

// In-memory cache for <5ms retrieval across questions
let inMemoryChunksCache: ResumeChunk[] | null = null;
const queryEmbeddingCache = new Map<string, number[]>();
let resolvedEmbeddingModel: string | null = 'text-embedding-004';

function getGroqKey(): string {
  try {
    return (
      localStorage.getItem(GROQ_KEY_PRIMARY) ||
      localStorage.getItem(GROQ_KEY_LEGACY) ||
      ''
    ).trim();
  } catch {
    return '';
  }
}

function getGeminiKey(): string {
  try {
    return (
      localStorage.getItem(GEMINI_KEY_PRIMARY) ||
      localStorage.getItem(GEMINI_KEY_LEGACY) ||
      ''
    ).trim();
  } catch {
    return '';
  }
}

// ============================================================================
// Tokenization & BM25 Helpers
// ============================================================================

/**
 * Extracts normalized technical & semantic tokens while preserving tech terms
 * like C++, C#, Node.js, Scikit-learn, pgvector, Llama-3.3, etc.
 */
export function tokenizeText(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const rawMatches = lower.match(/[a-z0-9][a-z0-9+#._/-]*[a-z0-9+#]|[a-z0-9]+/g) || [];
  const tokens: string[] = [];

  for (const raw of rawMatches) {
    const clean = raw.replace(/^[._/-]+|[._/-]+$/g, '');
    if (!clean) continue;

    if (!STOPWORDS.has(clean) && (clean.length >= 2 || clean === 'c' || clean === 'r')) {
      tokens.push(clean);
    }

    // Also add split sub-tokens for hyphenated/slashed/dotted names (e.g. "scikit-learn" -> "scikit", "learn")
    if (/[-_./]/.test(clean)) {
      const parts = clean.split(/[-_./]+/);
      for (const part of parts) {
        if (part && part.length >= 2 && !STOPWORDS.has(part) && part !== clean) {
          tokens.push(part);
        }
      }
    }
  }

  return tokens;
}

/**
 * Computes term-frequency map for a chunk (weighting title and techStack higher).
 */
export function buildChunkTokenVector(
  title: string,
  techStack: string[],
  content: string
): Record<string, number> {
  const tf: Record<string, number> = {};

  const addTokens = (text: string, weight: number) => {
    for (const tok of tokenizeText(text)) {
      tf[tok] = (tf[tok] || 0) + weight;
    }
  };

  addTokens(title, 3);
  addTokens(techStack.join(' '), 2.5);
  addTokens(content, 1);

  return tf;
}

function getTokenVectorLength(tokens: Record<string, number>): number {
  let sum = 0;
  for (const key in tokens) {
    sum += tokens[key];
  }
  return sum;
}

function computeBM25Scores(
  queryTokens: string[],
  chunks: ResumeChunk[]
): Map<string, number> {
  const scores = new Map<string, number>();
  const N = chunks.length;
  if (N === 0 || queryTokens.length === 0) {
    for (const c of chunks) scores.set(c.id, 0);
    return scores;
  }

  const uniqueQueryTokens = Array.from(new Set(queryTokens));
  const docLengths = chunks.map((c) => Math.max(1, getTokenVectorLength(c.tokens)));
  const avgDocLen =
    docLengths.reduce((acc, len) => acc + len, 0) / Math.max(1, N);

  const k1 = 1.5;
  const b = 0.75;

  // Document frequency for each query term
  const df = new Map<string, number>();
  for (const term of uniqueQueryTokens) {
    let count = 0;
    for (const chunk of chunks) {
      if ((chunk.tokens[term] || 0) > 0) count++;
    }
    df.set(term, count);
  }

  let maxScore = 0;
  chunks.forEach((chunk, idx) => {
    const dl = docLengths[idx];
    let score = 0;

    for (const term of uniqueQueryTokens) {
      const tf = chunk.tokens[term] || 0;
      if (tf <= 0) continue;

      const docFreq = df.get(term) || 0;
      // BM25+ style positive IDF
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const numerator = tf * (k1 + 1);
      const denominator = tf + k1 * (1 - b + b * (dl / Math.max(1, avgDocLen)));
      score += idf * (numerator / denominator);
    }

    scores.set(chunk.id, score);
    if (score > maxScore) maxScore = score;
  });

  // Normalize using query-length-aware saturation so a weak 1-word overlap never inflates to 1.0
  const normDivisor = Math.max(3.5, uniqueQueryTokens.length * 1.5);
  for (const [id, raw] of scores.entries()) {
    scores.set(id, Math.min(1, raw / normDivisor));
  }

  return scores;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeTerm(haystackLower: string, termLower: string): boolean {
  if (!termLower || termLower.length < 2) return false;
  // Ignore generic single-word English collisions unless length >= 3
  const escaped = escapeRegex(termLower);
  const regex = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
  return regex.test(haystackLower);
}

/**
 * Exact project-name & tech-stack keyword boost so mentioning any project name
 * or tool in the question guarantees that chunk ranks #1.
 */
function computeExactMatchBoost(question: string, chunk: ResumeChunk): number {
  const qLower = question.toLowerCase();
  let boost = 0;

  // 1. Exact project/role title match
  const cleanTitle = chunk.title
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (cleanTitle.length >= 4 && containsWholeTerm(qLower, cleanTitle)) {
    boost += 1.25;
  } else {
    // Check significant title words overlap (e.g. "fraud detection" for "Credit Card Fraud Detection")
    const titleWords = tokenizeText(cleanTitle).filter((w) => w.length >= 3);
    if (titleWords.length >= 2) {
      const matchedTitleWords = titleWords.filter((w) => containsWholeTerm(qLower, w));
      if (matchedTitleWords.length >= 2) {
        boost += 0.95;
      } else if (
        matchedTitleWords.length === 1 &&
        matchedTitleWords[0].length >= 6
      ) {
        boost += 0.5;
      }
    } else if (titleWords.length === 1 && titleWords[0].length >= 4) {
      if (containsWholeTerm(qLower, titleWords[0])) {
        boost += 0.9;
      }
    }
  }

  // 2. Tech stack exact keyword boost
  let techBoost = 0;
  for (const rawTech of chunk.techStack) {
    const tech = rawTech.trim().toLowerCase();
    if (!tech) continue;
    // Handle special short symbols safely
    if (tech === 'c++' || tech === 'c#') {
      if (qLower.includes(tech)) {
        techBoost += 0.4;
      }
      continue;
    }
    if (tech.length >= 2 && containsWholeTerm(qLower, tech)) {
      techBoost += 0.35;
    }
  }
  boost += Math.min(0.95, techBoost);

  // 3. Behavioral cue boost for behavioral_hook chunks
  if (chunk.type === 'behavioral_hook' && BEHAVIORAL_QUESTION_CUES.test(question)) {
    boost += 0.25;
  }

  return boost;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ============================================================================
// IndexedDB Persistence Layer (with localStorage fallback)
// ============================================================================

function openRAGDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }

    const request = indexedDB.open(RAG_DB_NAME, RAG_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RAG_STORE_NAME)) {
        db.createObjectStore(RAG_STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

function saveChunksToLocalStorageFallback(chunks: ResumeChunk[]): void {
  try {
    localStorage.setItem(RAG_LOCALSTORAGE_FALLBACK_KEY, JSON.stringify(chunks));
    localStorage.setItem(
      RAG_META_STORAGE_KEY,
      JSON.stringify({ count: chunks.length, updatedAt: Date.now() })
    );
  } catch {
    // If full embeddings exceed localStorage quota, store without dense vectors as lightweight fallback
    try {
      const compact = chunks.map((c) => ({ ...c, embedding: null }));
      localStorage.setItem(RAG_LOCALSTORAGE_FALLBACK_KEY, JSON.stringify(compact));
      localStorage.setItem(
        RAG_META_STORAGE_KEY,
        JSON.stringify({ count: chunks.length, updatedAt: Date.now() })
      );
    } catch {}
  }
}

function loadChunksFromLocalStorageFallback(): ResumeChunk[] {
  try {
    const raw = localStorage.getItem(RAG_LOCALSTORAGE_FALLBACK_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  return [];
}

export async function saveRAGChunksToDB(chunks: ResumeChunk[]): Promise<void> {
  inMemoryChunksCache = chunks;
  saveChunksToLocalStorageFallback(chunks);

  try {
    const db = await openRAGDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RAG_STORE_NAME, 'readwrite');
      const store = tx.objectStore(RAG_STORE_NAME);
      const clearReq = store.clear();

      clearReq.onsuccess = () => {
        for (const chunk of chunks) {
          store.put(chunk);
        }
      };

      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error('IndexedDB write transaction failed'));
      };
    });
  } catch (err) {
    console.warn('[ResumeRAG] IndexedDB write failed, using localStorage fallback:', err);
  }
}

export async function getAllRAGChunks(): Promise<ResumeChunk[]> {
  if (inMemoryChunksCache !== null) {
    return inMemoryChunksCache;
  }

  try {
    const db = await openRAGDatabase();
    const chunks = await new Promise<ResumeChunk[]>((resolve, reject) => {
      const tx = db.transaction(RAG_STORE_NAME, 'readonly');
      const store = tx.objectStore(RAG_STORE_NAME);
      const req = store.getAll();

      req.onsuccess = () => {
        const result = Array.isArray(req.result) ? (req.result as ResumeChunk[]) : [];
        resolve(result);
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
      tx.oncomplete = () => db.close();
    });

    if (chunks.length > 0) {
      inMemoryChunksCache = chunks;
      return chunks;
    }
  } catch (err) {
    console.warn('[ResumeRAG] IndexedDB read failed, falling back to localStorage:', err);
  }

  const fallback = loadChunksFromLocalStorageFallback();
  inMemoryChunksCache = fallback;
  return fallback;
}

export async function clearRAGVectorDB(): Promise<void> {
  inMemoryChunksCache = [];
  queryEmbeddingCache.clear();
  try {
    localStorage.removeItem(RAG_LOCALSTORAGE_FALLBACK_KEY);
    localStorage.removeItem(RAG_META_STORAGE_KEY);
  } catch {}

  try {
    const db = await openRAGDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RAG_STORE_NAME, 'readwrite');
      const store = tx.objectStore(RAG_STORE_NAME);
      store.clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {}
}

// Pre-warm in-memory cache immediately at startup in browser/Electron renderer
if (typeof indexedDB !== 'undefined') {
  void getAllRAGChunks().catch(() => {});
}

// ============================================================================
// Google GenAI Embedding Helper (`text-embedding-004`)
// ============================================================================

async function generateSingleEmbedding(
  ai: GoogleGenAI,
  text: string
): Promise<number[] | null> {
  const modelsToTry = resolvedEmbeddingModel
    ? [resolvedEmbeddingModel, ...(resolvedEmbeddingModel === 'text-embedding-004' ? ['gemini-embedding-001'] : ['text-embedding-004'])]
    : ['text-embedding-004', 'gemini-embedding-001'];

  for (const model of modelsToTry) {
    try {
      const response = await ai.models.embedContent({
        model,
        contents: text,
      });
      const values = response?.embeddings?.[0]?.values;
      if (Array.isArray(values) && values.length > 0) {
        resolvedEmbeddingModel = model;
        return values;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('NOT_FOUND') || msg.includes('404') || msg.includes('not found')) {
        continue;
      }
      console.warn(`[ResumeRAG] Embedding failed on ${model}:`, msg.slice(0, 120));
      return null;
    }
  }
  return null;
}

async function generateEmbeddingsForTexts(texts: string[]): Promise<Array<number[] | null>> {
  const geminiKey = getGeminiKey();
  if (!geminiKey || texts.length === 0) {
    return texts.map(() => null);
  }

  try {
    const ai = new GoogleGenAI({ apiKey: geminiKey });

    // Try batch embed first for speed
    const model = resolvedEmbeddingModel || 'text-embedding-004';
    try {
      const response = await ai.models.embedContent({
        model,
        contents: texts,
      });
      if (
        response?.embeddings &&
        response.embeddings.length === texts.length &&
        response.embeddings.every((e) => Array.isArray(e.values) && e.values.length > 0)
      ) {
        return response.embeddings.map((e) => e.values || null);
      }
    } catch {
      // Fallback to parallel individual calls (handles models that accept 1 content at a time)
    }

    return await Promise.all(texts.map((t) => generateSingleEmbedding(ai, t)));
  } catch (err) {
    console.warn('[ResumeRAG] Batch embedding initialization failed:', err);
    return texts.map(() => null);
  }
}

async function getQueryEmbeddingFast(
  question: string,
  timeoutMs = 220
): Promise<number[] | null> {
  const geminiKey = getGeminiKey();
  if (!geminiKey) return null;

  const cacheKey = question.trim().toLowerCase();
  const cached = queryEmbeddingCache.get(cacheKey);
  if (cached) return cached;

  try {
    const ai = new GoogleGenAI({ apiKey: geminiKey });
    const embeddingPromise = generateSingleEmbedding(ai, question);
    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), timeoutMs)
    );
    const result = await Promise.race([embeddingPromise, timeoutPromise]);
    if (result && result.length > 0) {
      if (queryEmbeddingCache.size > 100) {
        const firstKey = queryEmbeddingCache.keys().next().value;
        if (firstKey !== undefined) queryEmbeddingCache.delete(firstKey);
      }
      queryEmbeddingCache.set(cacheKey, result);
      return result;
    }
  } catch {}
  return null;
}

// ============================================================================
// Semantic Resume Chunking (`indexResumeToVectorDB`)
// ============================================================================

interface RawLLMChunk {
  type?: string;
  title?: string;
  techStack?: string[];
  content?: string;
}

const RAG_CHUNKER_SYSTEM_PROMPT = `You are a precision Resume Decomposition Engine for a Retrieval-Augmented Generation (RAG) interview copilot.
Decompose the candidate's resume into discrete, high-signal JSON chunks so each project, role, and story can be retrieved independently.

STRICT ZERO-HALLUCINATION RULES:
1. ONLY include technologies, libraries, tools, metrics, and dates EXPLICITLY stated in the resume.
2. NEVER invent or extrapolate tools (if a project mentions Python and Scikit-learn, NEVER add Kafka, Docker, Kubernetes, or AWS unless stated).
3. Return ONLY valid JSON (no markdown commentary outside JSON).

OUTPUT SCHEMA (JSON object with "chunks" array):
{
  "chunks": [
    {
      "type": "profile_summary",
      "title": "Candidate Profile & Core Skills",
      "techStack": ["Language 1", "Framework 1"],
      "content": "Degree, university, years/level, core skills, and overall background."
    },
    {
      "type": "project",
      "title": "Exact Project Name",
      "techStack": ["Exact Tool 1", "Exact Tool 2"],
      "content": "Architecture, what was built, metrics/results, realistic stack-grounded limitations, and concise STAR story."
    },
    {
      "type": "experience",
      "title": "Company Name — Role Title",
      "techStack": ["Exact Tool 1", "Exact Tool 2"],
      "content": "Duration, responsibilities, architecture built, and quantified engineering impact."
    },
    {
      "type": "behavioral_hook",
      "title": "STAR Hook: [Project or Company Name]",
      "techStack": ["Relevant Tool 1"],
      "content": "Concrete debugging, conflict, performance bottleneck, or engineering trade-off story tied directly to that project/role."
    }
  ]
}

REQUIREMENTS:
- Emit exactly 1 "profile_summary" chunk.
- Emit 1 dedicated "project" chunk for EVERY project on the resume.
- Emit 1 dedicated "experience" chunk for EVERY internship or work role on the resume.
- Emit 1–3 "behavioral_hook" chunks tied to the strongest projects/roles.`;

function normalizeChunkType(raw?: string): ResumeChunkType {
  const t = (raw || '').toLowerCase().trim();
  if (t === 'profile_summary' || t.includes('profile') || t.includes('summary')) {
    return 'profile_summary';
  }
  if (t === 'experience' || t.includes('work') || t.includes('intern')) {
    return 'experience';
  }
  if (t === 'behavioral_hook' || t.includes('behavior') || t.includes('hook') || t.includes('star')) {
    return 'behavioral_hook';
  }
  return 'project';
}

function parseChunksFromLLMOutput(rawText: string): RawLLMChunk[] {
  const stripped = rawText
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  const tryParse = (candidate: string): RawLLMChunk[] | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.chunks)) return parsed.chunks;
    } catch {}
    return null;
  };

  const direct = tryParse(stripped);
  if (direct) return direct;

  const objMatch = stripped.match(/\{[\s\S]*\}/);
  if (objMatch) {
    const parsedObj = tryParse(objMatch[0]);
    if (parsedObj) return parsedObj;
  }

  const arrMatch = stripped.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    const parsedArr = tryParse(arrMatch[0]);
    if (parsedArr) return parsedArr;
  }

  return [];
}

function buildFallbackChunks(rawResumeText: string): RawLLMChunk[] {
  const lines = rawResumeText
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const chunks: RawLLMChunk[] = [
    {
      type: 'profile_summary',
      title: 'Candidate Profile & Core Skills',
      techStack: [],
      content: lines.slice(0, 12).join(' ').slice(0, 900),
    },
  ];

  // Split remaining text into balanced chunks (~600 chars each) so retrieval never returns empty
  const rest = lines.slice(12).join('\n');
  if (rest.length > 0) {
    const paragraphs = rest.split(/\n(?=[A-Z0-9•*-])/).filter((p) => p.trim().length > 30);
    let idx = 1;
    for (const para of paragraphs.slice(0, 8)) {
      const firstLine = para.split('\n')[0].replace(/^[•*-]\s*/, '').slice(0, 60).trim();
      chunks.push({
        type: 'project',
        title: firstLine || `Resume Section ${idx}`,
        techStack: [],
        content: para.slice(0, 800),
      });
      idx++;
    }
  }

  return chunks;
}

async function runLLMChunkDecomposition(
  cleanResume: string,
  jobDescription: string
): Promise<string> {
  const userPrompt = `Candidate Resume:\n${cleanResume.slice(0, 9000)}\n\nTarget Job Description:\n${(
    jobDescription || 'Software Engineering / AI-ML Role'
  ).slice(0, 3000)}\n\nReturn ONLY the JSON object with "chunks".`;

  const groqKey = getGroqKey();
  if (groqKey && groqKey.startsWith('gsk_') && groqKey.length > 20) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'llama-3.3-70b-versatile',
          temperature: 0.1,
          max_tokens: 3200,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: RAG_CHUNKER_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const content = data.choices?.[0]?.message?.content || '';
        if (content.trim()) return content;
      }
    } catch (err) {
      console.warn('[ResumeRAG] Groq chunking failed, falling back to Gemini:', err);
    }
  }

  const geminiKey = getGeminiKey();
  if (!geminiKey) {
    throw new Error(
      'Please configure a valid Groq or Gemini API key in Settings or the Context tab before indexing.'
    );
  }

  if (typeof window !== 'undefined' && window.electronAPI?.geminiGenerate) {
    const res = await window.electronAPI.geminiGenerate({
      apiKey: geminiKey,
      prompt: `${RAG_CHUNKER_SYSTEM_PROMPT}\n\n${userPrompt}`,
      model: 'gemini-3.5-flash-lite',
      temperature: 0.1,
    });
    if (res.ok && res.text) {
      return res.text;
    }
  }

  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const response = await ai.models.generateContent({
    model: 'gemini-3.5-flash-lite',
    contents: userPrompt,
    config: {
      systemInstruction: RAG_CHUNKER_SYSTEM_PROMPT,
      temperature: 0.1,
    },
  });
  return response.text || '';
}

/**
 * Semantically chunks the resume via LLM, computes dense `text-embedding-004`
 * vectors (when Gemini key is available) + local BM25 token vectors, and persists
 * to IndexedDB (`only_layers_rag_db`) with localStorage fallback.
 */
export async function indexResumeToVectorDB(
  rawResumeText: string,
  jobDescription = ''
): Promise<RAGIndexResult> {
  const cleanResume = rawResumeText.trim();
  if (!cleanResume || cleanResume.length < 20) {
    throw new Error(
      'Resume text is empty or too short. Please upload a valid resume or paste the text directly.'
    );
  }

  let rawOutput = '';
  try {
    rawOutput = await runLLMChunkDecomposition(cleanResume, jobDescription);
  } catch (err) {
    console.warn('[ResumeRAG] LLM chunking error, checking fallback:', err);
    throw err;
  }

  let rawChunks = parseChunksFromLLMOutput(rawOutput);
  if (rawChunks.length === 0) {
    rawChunks = buildFallbackChunks(cleanResume);
  }

  const normalizedDrafts = rawChunks
    .filter((c) => c && (c.content || c.title))
    .map((raw, idx) => {
      const type = normalizeChunkType(raw.type);
      const title = (raw.title || `Chunk ${idx + 1}`).trim();
      const techStack = Array.isArray(raw.techStack)
        ? raw.techStack.map((t) => String(t).trim()).filter(Boolean)
        : [];
      const content = (raw.content || title).trim();
      return {
        id: `${type}_${idx + 1}_${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 28)}`,
        type,
        title,
        techStack,
        content,
      };
    });

  // Generate dense embeddings via Google GenAI `text-embedding-004` if Gemini key is available
  const embeddingTexts = normalizedDrafts.map(
    (d) => `[${d.type}] ${d.title}\nTech: ${d.techStack.join(', ')}\n${d.content}`
  );
  const embeddings = await generateEmbeddingsForTexts(embeddingTexts);

  const finalChunks: ResumeChunk[] = normalizedDrafts.map((draft, i) => ({
    id: draft.id,
    type: draft.type,
    title: draft.title,
    techStack: draft.techStack,
    content: draft.content,
    embedding: embeddings[i] || null,
    tokens: buildChunkTokenVector(draft.title, draft.techStack, draft.content),
  }));

  await saveRAGChunksToDB(finalChunks);
  queryEmbeddingCache.clear();

  const detectedProjects = finalChunks
    .filter((c) => c.type === 'project')
    .map((c) => c.title);

  // Sync detected projects into localStorage if available
  if (detectedProjects.length > 0) {
    try {
      const existingRaw = localStorage.getItem(DETECTED_PROJECTS_KEY);
      if (!existingRaw) {
        localStorage.setItem(DETECTED_PROJECTS_KEY, JSON.stringify(detectedProjects));
      }
    } catch {}
  }

  return {
    chunks: finalChunks,
    detectedProjects,
    hasEmbeddings: finalChunks.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0),
    indexedAt: Date.now(),
  };
}

// ============================================================================
// Fast Hybrid Top-K Retrieval (<50ms)
// ============================================================================

/**
 * Scores all stored chunks using Hybrid Search:
 * 70% cosine similarity on dense embeddings + 30% BM25/exact project-name boost.
 * Returns Top-K most relevant chunks PLUS the `profile_summary` chunk.
 */
export async function retrieveRelevantResumeChunks(
  question: string,
  topK = 3
): Promise<RAGRetrievalResult> {
  const startTime = performance.now();
  const allChunks = await getAllRAGChunks();

  if (allChunks.length === 0) {
    return {
      chunks: [],
      topMatches: [],
      profileSummary: null,
      matchedLabels: [],
      latencyMs: Math.round(performance.now() - startTime),
      usedEmbeddings: false,
    };
  }

  const profileSummary =
    allChunks.find((c) => c.type === 'profile_summary') || null;
  const candidatePool = allChunks.filter((c) => c.type !== 'profile_summary');
  const poolToScore = candidatePool.length > 0 ? candidatePool : allChunks;

  const queryTokens = tokenizeText(question);
  const bm25Scores = computeBM25Scores(queryTokens, poolToScore);

  const hasChunkEmbeddings = poolToScore.some(
    (c) => Array.isArray(c.embedding) && c.embedding.length > 0
  );
  const queryEmbedding = hasChunkEmbeddings
    ? await getQueryEmbeddingFast(question, 220)
    : null;
  const usedEmbeddings = Boolean(queryEmbedding && queryEmbedding.length > 0);

  const scored: RetrievedChunkResult[] = poolToScore.map((chunk) => {
    const bm25Score = bm25Scores.get(chunk.id) || 0;
    const exactBoost = computeExactMatchBoost(question, chunk);
    const cosineScore =
      usedEmbeddings && chunk.embedding && queryEmbedding
        ? Math.max(0, cosineSimilarity(queryEmbedding, chunk.embedding))
        : 0;

    // 70% cosine similarity + 30% BM25 + exact project-name/tool keyword boost
    const hybridBase = usedEmbeddings
      ? 0.7 * cosineScore + 0.3 * bm25Score
      : bm25Score;

    const score = hybridBase + exactBoost;

    return {
      chunk,
      score,
      cosineScore,
      bm25Score,
      exactBoost,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const topMatches = scored.slice(0, Math.max(1, topK));

  const selectedChunks: ResumeChunk[] = [];
  const seenIds = new Set<string>();

  if (profileSummary) {
    selectedChunks.push(profileSummary);
    seenIds.add(profileSummary.id);
  }
  for (const m of topMatches) {
    if (!seenIds.has(m.chunk.id)) {
      selectedChunks.push(m.chunk);
      seenIds.add(m.chunk.id);
    }
  }

  const matchedLabels = topMatches.map((m) => m.chunk.title);
  const latencyMs = Math.max(1, Math.round(performance.now() - startTime));

  return {
    chunks: selectedChunks,
    topMatches,
    profileSummary,
    matchedLabels,
    latencyMs,
    usedEmbeddings,
  };
}

const EXPLICIT_RESUME_INTENT_REGEX =
  /\b(?:your project|your projects|your resume|your cv|you built|you've built|you created|you implemented|you designed|you developed|your experience|your internship|your internships|your role|your background|your tech stack|your stack|tell me about a time|challenge you faced|walk me through|why did you use|why did you choose|in your project|at your (?:last|previous|current) (?:job|company|role|internship))\b/i;

export function hasExplicitResumeIntent(question: string): boolean {
  return EXPLICIT_RESUME_INTENT_REGEX.test(question || '');
}

/**
 * 2-Mode RAG Relevance Gate & Global Knowledge Router:
 * - Mode A (RESUME_GROUNDED): Triggered ONLY when the question explicitly references the
 *   candidate's background/projects OR when the top RAG chunk is a high-confidence match
 *   (exact project name match OR hybrid score >= 0.55). Injects ONLY chunks with score >= 0.45.
 * - Mode B (GLOBAL_TECHNICAL): Default for general technical/conceptual questions (ML, System
 *   Design, DSA, Databases, Cloud) that do not strongly match the resume. Injects ZERO resume chunks.
 */
export async function classifyAndRetrieveContext(
  question: string,
  topK = 3
): Promise<ClassifiedContextResult> {
  const retrieval = await retrieveRelevantResumeChunks(question, topK);

  if (retrieval.chunks.length === 0) {
    return {
      mode: 'GLOBAL_TECHNICAL',
      chunks: [],
      topMatches: [],
      matchedLabels: [],
      latencyMs: retrieval.latencyMs,
      reason: 'No resume chunks indexed — using global technical knowledge',
    };
  }

  const explicitIntent = hasExplicitResumeIntent(question);
  const topMatch = retrieval.topMatches[0];
  const hasExactProjectMatch = Boolean(topMatch && topMatch.exactBoost >= 0.9);
  const hasHighConfidenceScore = Boolean(topMatch && topMatch.score >= 0.55);

  if (!explicitIntent && !hasExactProjectMatch && !hasHighConfidenceScore) {
    return {
      mode: 'GLOBAL_TECHNICAL',
      chunks: [],
      topMatches: retrieval.topMatches,
      matchedLabels: [],
      latencyMs: retrieval.latencyMs,
      reason: `General technical question (top score: ${topMatch ? topMatch.score.toFixed(2) : '0.00'} < 0.55) — using global technical knowledge`,
    };
  }

  // Mode A: RESUME_GROUNDED — inject ONLY matching chunks (score >= 0.45)
  const strongMatches = retrieval.topMatches.filter((m) => m.score >= 0.45);
  const selectedChunks: ResumeChunk[] = [];
  const seenIds = new Set<string>();

  if (strongMatches.length > 0) {
    for (const m of strongMatches) {
      if (!seenIds.has(m.chunk.id)) {
        selectedChunks.push(m.chunk);
        seenIds.add(m.chunk.id);
      }
    }
    if (retrieval.profileSummary && !seenIds.has(retrieval.profileSummary.id)) {
      selectedChunks.unshift(retrieval.profileSummary);
      seenIds.add(retrieval.profileSummary.id);
    }
  } else {
    // Explicit resume intent (e.g. "Walk me through your background") with no single dominant project
    if (retrieval.profileSummary) {
      selectedChunks.push(retrieval.profileSummary);
      seenIds.add(retrieval.profileSummary.id);
    }
    for (const m of retrieval.topMatches.slice(0, 2)) {
      if (!seenIds.has(m.chunk.id)) {
        selectedChunks.push(m.chunk);
        seenIds.add(m.chunk.id);
      }
    }
  }

  const matchedLabels =
    strongMatches.length > 0
      ? strongMatches.map((m) => m.chunk.title)
      : selectedChunks.map((c) => c.title);

  return {
    mode: 'RESUME_GROUNDED',
    chunks: selectedChunks,
    topMatches: retrieval.topMatches,
    matchedLabels,
    latencyMs: retrieval.latencyMs,
    reason: explicitIntent
      ? 'Explicit resume/experience intent detected'
      : `High-confidence RAG match (${topMatch.chunk.title}: ${topMatch.score.toFixed(2)})`,
  };
}

/**
 * Formats retrieved RAG chunks into a clean, compact prompt context block.
 */
export function formatRAGChunksForPrompt(chunks: ResumeChunk[]): string {
  if (!chunks || chunks.length === 0) return '';
  return chunks
    .map((chunk) => {
      const stackLine =
        chunk.techStack.length > 0 ? ` | Stack: ${chunk.techStack.join(', ')}` : '';
      return `[${chunk.type.toUpperCase()}] ${chunk.title}${stackLine}\n${chunk.content}`;
    })
    .join('\n\n');
}

/**
 * Builds a concise technical vocabulary `prompt` string for Groq Whisper
 * from stored RAG chunks (project names + exact tech stack) to boost ASR accuracy.
 */
export function buildWhisperVocabularyPrompt(): string {
  const chunks =
    inMemoryChunksCache && inMemoryChunksCache.length > 0
      ? inMemoryChunksCache
      : loadChunksFromLocalStorageFallback();

  const projectNames: string[] = [];
  const techTerms: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (target: string[], raw: string) => {
    const clean = raw.trim();
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      target.push(clean);
    }
  };

  for (const chunk of chunks) {
    if (chunk.type === 'project' || chunk.type === 'experience') {
      pushUnique(projectNames, chunk.title);
    }
    for (const tech of chunk.techStack) {
      pushUnique(techTerms, tech);
    }
  }

  // Fallback to detected projects in localStorage if RAG DB isn't populated yet
  if (projectNames.length === 0) {
    try {
      const raw = localStorage.getItem(DETECTED_PROJECTS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const p of parsed) {
            pushUnique(projectNames, String(p));
          }
        }
      }
    } catch {}
  }

  if (projectNames.length === 0 && techTerms.length === 0) {
    return '';
  }

  const parts: string[] = [];
  if (projectNames.length > 0) {
    parts.push(`projects: ${projectNames.slice(0, 8).join(', ')}`);
  }
  if (techTerms.length > 0) {
    parts.push(`tech stack: ${techTerms.slice(0, 20).join(', ')}`);
  }

  // Keep under ~240 chars so Whisper uses it cleanly as a vocabulary prior
  return `Technical interview about ${parts.join('; ')}.`.slice(0, 240);
}
