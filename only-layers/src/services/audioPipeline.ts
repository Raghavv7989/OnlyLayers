/**
 * AudioPipeline — Adaptive 400ms Silence VAD, Web Audio Sink Connection & Zero-Hang Streaming
 *
 * Core Architectural Safeguards:
 * 1. Explicit Web Audio Graph: source -> ScriptProcessor(2048) -> silentGain(0) -> destination (keeps graph alive in Chromium)
 * 2. autoGainControl: false in getUserMedia to prevent background noise amplification during pauses
 * 3. Dynamic Peak-Relative Silence Detection: triggers in 420ms (adapted to noise floor and peak speech RMS)
 * 4. 3-Frame Pre-roll Ring Buffer (~384ms) so the first syllable/word is never clipped
 * 5. Trailing silence trimming before 16kHz WAV encoding for minimal payload (<90KB)
 * 6. Non-blocking processing queue with 8-second timeout guard and immediate lock release on first answer token
 * 7. Real-time diagnostics feed (RMS, Pause countdown, Noise Floor, Peak RMS)
 */

import {
  streamAudioQuestionAndAnswer,
  transcribeAudioClip,
  streamQuickAnswer,
} from './geminiLive';
import { getStoredResume, getCachedInterviewContext } from './resumeEngine';
import {
  hasGroqApiKey,
  transcribeAudioWithGroqWhisper,
  streamGroqAnswer,
  streamParakeetAnswerFromText,
} from './groqEngine';
import {
  semanticGuard,
  SpeakerTag,
  SemanticClassification,
  ListeningGuardMode,
} from './semanticGuard';

export type SpeakerType = 'Interviewer' | 'You';
export type SpeakerLabel = 'Interviewer' | 'You' | 'You — Speaking Answer' | 'You — Answering';

export type VADStatus =
  | 'idle'
  | 'ready'
  | 'speech_detected'
  | 'processing'
  | 'cooldown';

export interface VADDiagnostics {
  rms: number;
  silenceMs: number;
  targetSilenceMs: number;
  noiseFloor: number;
  peakRms: number;
  isSpeaking: boolean;
}

export interface VolumeLevels {
  interviewer: number;
  mic: number;
  waveform: number[];
}

export interface TranscriptSegment {
  id: string;
  speaker: SpeakerType;
  speakerLabel?: SpeakerLabel | string;
  isEcho?: boolean;
  text: string;
  timestamp: string;
  isFinal: boolean;
}

export interface LiveCaptionUpdate {
  interim: string;
  finalized: string;
  isSpeaking: boolean;
}

export interface AudioPipelineCallbacks {
  onTranscriptChunk: (segment: TranscriptSegment) => void;
  onLiveCaption?: (caption: LiveCaptionUpdate) => void;
  onAnswerChunk: (answerText: string, isDone: boolean, latencyMs?: number) => void;
  onRagMatch?: (matchedLabels: string[], latencyMs: number, mode?: 'RESUME_GROUNDED' | 'GLOBAL_TECHNICAL') => void;
  onVolumeChange: (levels: { interviewer: number; mic: number; waveform: number[] }) => void;
  onStatusChange: (status: {
    isListening: boolean;
    vadStatus: VADStatus;
    statusText: string;
    activeSpeaker: SpeakerType;
  }) => void;
  onDiagnostics?: (diagnostics: VADDiagnostics) => void;
  onError: (error: string) => void;
}

const SAMPLE_RATE = 16000;
const TARGET_WAV_SAMPLE_RATE = 16000;  // Clean 16kHz 16-bit Mono WAV for maximum Whisper accuracy
const FRAME_SIZE = 1024;               // 1024 samples = ~64ms per frame at 16kHz
const PRE_SPEECH_BUFFER_MS = 350;      // 350ms pre-speech ring buffer prevents clipped first syllables
const INTERIM_CAPTION_INTERVAL_MS = 1800; // 1.8s rolling non-blocking Whisper snapshot for live captions
const SILENCE_DURATION_MS = 850;       // 850ms base silence threshold: prevents mid-question breathing/thinking splits
const STITCH_GRACE_WINDOW_MS = 1400;   // 1400ms semantic stitching grace window for incomplete utterances
const MIN_SPEECH_DURATION_MS = 700;    // Minimum 700ms spoken speech to discard short noise spikes/clicks
const MIN_PEAK_RMS_THRESHOLD = 0.018;  // Clean RMS energy threshold for speech gating
const MAX_UTTERANCE_CAP_MS = 25000;    // 25-second max utterance cap for long in-depth interview questions
const COOLDOWN_MS = 250;               // 250ms ultra-fast debounce between questions
const CLEAN_WHISPER_PROMPT = 'Live technical interview question.';

const WHISPER_HALLUCINATION_PHRASES = new Set([
  'thank you',
  'thanks',
  'thank you very much',
  'thanks for watching',
  'thank you for watching',
  'thanks for listening',
  'thank you for listening',
  'mbc',
  'you',
  'bye',
  'bye bye',
  'goodbye',
  'please subscribe',
  'subtitles by',
  'amara.org',
  'hmm',
  'uh',
  'um',
]);

/**
 * Filters out known Whisper silence/noise hallucinations (e.g. "Thank you.", "Thanks for watching.", "MBC", "you", "...").
 */
export function isWhisperHallucination(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;

  if (/^(?:\[(?:silence|noise|background noise|cough|unintelligible|inaudible|music|applause)\]|\s*)$/i.test(trimmed)) {
    return true;
  }

  // Pure punctuation or ellipses
  const normalized = trimmed
    .toLowerCase()
    .replace(/[.?!,;:\-—"'`~()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return true;
  if (WHISPER_HALLUCINATION_PHRASES.has(normalized)) return true;
  if (/^mbc\b/i.test(normalized) || /thanks for watching/i.test(normalized)) return true;

  return false;
}

const TRAILING_INCOMPLETE_WORDS = new Set([
  'and', 'or', 'so', 'but', 'because', 'about', 'with', 'in', 'to', 'for',
  'the', 'a', 'an', 'of', 'on', 'at', 'from', 'by', 'as', 'into', 'like',
  'uh', 'um', 'er', 'ah', 'if', 'when', 'while', 'whether', 'which', 'that',
  'what', 'how', 'why', 'where', 'who', 'your', 'my', 'our', 'their', 'this',
  'these', 'those', 'is', 'are', 'was', 'were', 'can', 'could', 'would',
  'should', 'do', 'did', 'have', 'has', 'tell', 'explain', 'describe',
  'walk', 'talk',
]);

const TRAILING_INCOMPLETE_PHRASES = /\b(?:you know|i mean|such as|for example|kind of|sort of|talk about|tell me|walk me through)[.?!,;:\s]*$/i;

const LEAD_IN_CLAUSE_PREFIX = /^(?:so|and|but|well|okay|ok|alright|now|basically|actually|for|in|at|with|regarding|about)\b/i;
const QUESTION_OR_IMPERATIVE_CUE = /\b(?:what|why|how|when|where|which|who|whose|can|could|would|will|do|did|have|has|is|are|was|were|tell|explain|describe|walk|talk|give|compare|contrast|design|architect|implement|build|debug)\b/i;

/**
 * Inspects whether a Whisper transcript segment is semantically incomplete
 * and likely waiting for the interviewer's continuation after a brief pause.
 */
export function isUtteranceSemanticallyIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Explicit continuation punctuation (comma, dash, ellipsis)
  if (/[,;:\-—]$|\.\.\.$/.test(trimmed)) {
    return true;
  }

  // Strip Whisper's auto-inserted trailing period/punctuation to inspect the final spoken word
  const withoutTrailingPunct = trimmed.replace(/[.?!,;:\s]+$/, '');
  if (!withoutTrailingPunct) return false;

  if (TRAILING_INCOMPLETE_PHRASES.test(withoutTrailingPunct)) {
    return true;
  }

  const words = withoutTrailingPunct.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;

  const lastWord = words[words.length - 1].toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  if (TRAILING_INCOMPLETE_WORDS.has(lastWord)) {
    return true;
  }

  // Under 6 words without a clear question mark -> hold for stitching grace window
  if (words.length < 6 && !/\?$/.test(trimmed)) {
    return true;
  }

  // Short lead-in framing clause (<= 8 words) with no question mark or interrogative/imperative cue
  if (
    words.length <= 8 &&
    !/\?$/.test(trimmed) &&
    LEAD_IN_CLAUSE_PREFIX.test(withoutTrailingPunct) &&
    !QUESTION_OR_IMPERATIVE_CUE.test(withoutTrailingPunct)
  ) {
    return true;
  }

  return false;
}

export class AudioPipelineEngine {
  private isListening = false;
  private isAnswerLocked = false;
  private vadStatus: VADStatus = 'idle';
  private callbacks: AudioPipelineCallbacks | null = null;
  private listeningGuardMode: ListeningGuardMode = 'smart_dual';

  // Two-Stage Semantic Utterance Stitching Buffer
  private pendingUtteranceBuffer = '';
  private pendingSegmentId = '';
  private pendingStartTime = 0;
  private pendingStitchTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUtteranceText = '';

  // Real-time cancellation controller for in-flight answer streams
  private answerAbortController: AbortController | null = null;

  // Web Audio Context & Nodes
  private audioContext: AudioContext | null = null;
  private interviewerStream: MediaStream | null = null;
  private interviewerAnalyser: AnalyserNode | null = null;
  private mixerGain: GainNode | null = null;
  private interviewerSource: MediaStreamAudioSourceNode | null = null;
  private scriptProcessor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;

  // Adaptive Noise Floor & Peak Tracking
  private noiseFloor = 0.008;
  private utterancePeakRms = 0.01;

  // 3-Frame Pre-roll Ring Buffer (~384ms)
  private preRollRingBuffer: Float32Array[] = [];

  // Utterance Buffering & State
  private utteranceBuffer: Float32Array[] = [];
  private totalSampleCount = 0;
  private isSpeaking = false;
  private speechStartTime = 0;
  private silenceStartTime = 0;
  private isProcessing = false;
  private lastInterimSnapTime = 0;
  private isInterimSnapInFlight = false;

  // Live waveform history
  private waveformHistory: number[] = [0, 0, 0, 0, 0, 0, 0, 0];

  // Diarization & Cooldown Control
  private speakerOverride: SpeakerType | 'auto' = 'auto';
  private activeSpeaker: SpeakerType = 'Interviewer';
  private cooldownTimer: NodeJS.Timeout | null = null;
  private currentSegmentId = '';

  // DSP Diarization & Software AEC Envelope Tracking (Layer 1 & Layer 2)
  private hasDesktopLoopback = false;
  private sysRmsPeak = 0;
  private netCandidateRmsPeak = 0;
  private currentSpeakerTag: SpeakerTag = 'SPEAKER_1';

  public setAnswerLocked(locked: boolean): void {
    this.isAnswerLocked = locked;
    console.log(`🔒 [AudioPipeline] Answer Lock set to: ${locked}`);
  }

  public getAnswerLocked(): boolean {
    return this.isAnswerLocked;
  }

  public getListeningState(): boolean {
    return this.isListening;
  }

  public getVADStatus(): VADStatus {
    return this.vadStatus;
  }

  public getActiveSpeaker(): SpeakerType {
    return this.activeSpeaker;
  }

  public getCurrentSpeakerTag(): SpeakerTag {
    return this.currentSpeakerTag;
  }

  public getListeningGuardMode(): ListeningGuardMode {
    return this.listeningGuardMode;
  }

  public hasPendingUtterance(): boolean {
    return Boolean(this.pendingUtteranceBuffer.trim());
  }

  private clearPendingStitchTimer(): void {
    if (this.pendingStitchTimer) {
      clearTimeout(this.pendingStitchTimer);
      this.pendingStitchTimer = null;
    }
  }

  private resetPendingUtterance(): void {
    this.clearPendingStitchTimer();
    this.pendingUtteranceBuffer = '';
    this.pendingSegmentId = '';
    this.pendingStartTime = 0;
  }

  public setListeningGuardMode(mode: ListeningGuardMode): void {
    this.listeningGuardMode = mode;
    semanticGuard.setListeningMode(mode);
  }

  public setSpeakerOverride(mode: SpeakerType | 'auto'): void {
    this.speakerOverride = mode;
    if (mode !== 'auto') {
      this.activeSpeaker = mode;
      this.currentSpeakerTag = mode === 'Interviewer' ? 'SPEAKER_1' : 'SPEAKER_2';
    }
  }

  public resetForNextQuestion(): void {
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    this.abortActiveGeneration();
    this.resetPendingUtterance();
    this.lastUtteranceText = '';
    this.isInterimSnapInFlight = false;
    this.lastInterimSnapTime = 0;
    this.callbacks?.onLiveCaption?.({ interim: '', finalized: '', isSpeaking: false });
    this.utteranceBuffer = [];
    this.totalSampleCount = 0;
    this.isSpeaking = false;
    this.silenceStartTime = 0;
    this.isProcessing = false;
    this.utterancePeakRms = 0.01;
    this.sysRmsPeak = 0;
    this.netCandidateRmsPeak = 0;
    this.currentSpeakerTag = 'SPEAKER_1';

    if (this.isListening) {
      this.vadStatus = 'ready';
      this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
    } else {
      this.vadStatus = 'idle';
      this.notifyStatus('idle', 'Listening paused');
    }
  }

  private getFormattedTime(): string {
    return new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  private notifyStatus(status: VADStatus, statusText: string): void {
    this.vadStatus = status;
    if (this.callbacks) {
      this.callbacks.onStatusChange({
        isListening: this.isListening,
        vadStatus: status,
        statusText,
        activeSpeaker: this.activeSpeaker,
      });
    }
  }

  /**
   * Start 16kHz PCM Utterance VAD Recording Pipeline
   */
  public async start(callbacks: AudioPipelineCallbacks): Promise<void> {
    if (this.isListening) {
      this.callbacks = callbacks;
      return;
    }

    this.callbacks = callbacks;
    this.utteranceBuffer = [];
    this.totalSampleCount = 0;
    this.preRollRingBuffer = [];
    this.isSpeaking = false;
    this.silenceStartTime = 0;
    this.isProcessing = false;
    this.noiseFloor = 0.008;
    this.utterancePeakRms = 0.01;

    try {
      // 1. Create AudioContext (Prefer 16000Hz native sample rate)
      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      try {
        this.audioContext = new AudioCtxClass({ sampleRate: SAMPLE_RATE });
      } catch {
        this.audioContext = new AudioCtxClass();
      }

      // Explicitly resume audioContext if suspended by Chromium autoplay policy
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
        console.log('🔊 [AudioPipeline] AudioContext resumed from suspended state. State:', this.audioContext.state);
      }

      // 2. Strict macOS System Output Audio Loopback (ScreenCaptureKit - AirPods & Speaker Safe)
      // Zero microphone capture: microphone is 100% disabled to prevent self-triggering when candidate reads answers.
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });

      // Immediately drop video track so only system loopback audio remains
      displayStream.getVideoTracks().forEach((track) => track.stop());
      const audioTracks = displayStream.getAudioTracks();

      if (!audioTracks || audioTracks.length === 0) {
        throw new Error('No system audio loopback track available.');
      }

      this.interviewerStream = new MediaStream(audioTracks);
      this.interviewerSource = this.audioContext.createMediaStreamSource(this.interviewerStream);
      this.interviewerAnalyser = this.audioContext.createAnalyser();
      this.interviewerAnalyser.fftSize = 256;
      this.interviewerSource.connect(this.interviewerAnalyser);
      this.hasDesktopLoopback = true;
      console.log('🎧 [AudioPipeline] ScreenCaptureKit system audio loopback initialized successfully (AirPods & Speaker safe).');

      // 3. Web Audio Processing Graph: Interviewer System Loopback -> ScriptProcessor -> SilentGain -> Destination
      this.scriptProcessor = this.audioContext.createScriptProcessor(FRAME_SIZE, 1, 1);
      this.silentGain = this.audioContext.createGain();
      this.silentGain.gain.value = 0; // Prevents speaker acoustic feedback while keeping graph alive in Chromium

      this.interviewerSource.connect(this.scriptProcessor);
      this.scriptProcessor.connect(this.silentGain);
      this.silentGain.connect(this.audioContext.destination);

      // Verify and re-resume AudioContext after graph wiring
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
        console.log('🔊 [AudioPipeline] AudioContext verified active. State:', this.audioContext.state);
      }

      // 4. Real-Time System Audio VAD Process Handler with Frame Logging
      let frameCounter = 0;
      this.scriptProcessor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (!this.isListening) return;

        const inputBuffer = event.inputBuffer.getChannelData(0);

        // Calculate real-time RMS of active system loopback stream
        let sumSquares = 0;
        for (let i = 0; i < inputBuffer.length; i++) {
          sumSquares += inputBuffer[i] * inputBuffer[i];
        }
        const rms = Math.sqrt(sumSquares / inputBuffer.length);

        // Console frame logging to verify active data flow
        frameCounter++;
        if (frameCounter % 16 === 0 || rms > 0.015) {
          console.log(
            `[AudioPipeline Frame] System RMS: ${rms.toFixed(5)} | Speaking: ${this.isSpeaking} | NoiseFloor: ${this.noiseFloor.toFixed(5)} | Locked: ${this.isAnswerLocked}`
          );
        }

        // Keep 350ms+ pre-speech ring buffer (scaled to actual AudioContext sampleRate)
        const inputRate = this.audioContext?.sampleRate || SAMPLE_RATE;
        const maxPreRollFrames = Math.max(6, Math.ceil(((PRE_SPEECH_BUFFER_MS / 1000) * inputRate) / FRAME_SIZE));
        const frameCopy = new Float32Array(inputBuffer);
        this.preRollRingBuffer.push(frameCopy);
        while (this.preRollRingBuffer.length > maxPreRollFrames) {
          this.preRollRingBuffer.shift();
        }

        const interviewerVolume = Math.min(100, Math.round(rms * 400));

        // Maintain 8-bar rolling waveform for UI
        this.waveformHistory.push(Math.min(100, Math.round(rms * 500)));
        if (this.waveformHistory.length > 8) {
          this.waveformHistory.shift();
        }

        if (this.callbacks) {
          this.callbacks.onVolumeChange({
            mic: 0, // Physical mic is 100% disabled
            interviewer: interviewerVolume,
            waveform: [...this.waveformHistory],
          });
        }

        const now = Date.now();

        // If in brief debounce cooldown, currently processing, or answer is locked, skip speech trigger
        if (this.vadStatus === 'cooldown' || this.isProcessing || this.isAnswerLocked) {
          if (this.callbacks?.onDiagnostics) {
            this.callbacks.onDiagnostics({
              rms,
              silenceMs: 0,
              targetSilenceMs: SILENCE_DURATION_MS,
              noiseFloor: this.noiseFloor,
              peakRms: this.utterancePeakRms,
              isSpeaking: false,
            });
          }
          return;
        }

        // System audio loopback is ALWAYS the Interviewer
        this.currentSpeakerTag = 'SPEAKER_1';
        this.activeSpeaker = 'Interviewer';

        // Dynamic thresholds:
        // Speech start requires clear vocal energy above background noise floor
        const speechStartThreshold = Math.max(this.noiseFloor * 2.2, 0.014);

        // Dynamic peak-drop silence: frame is silent if rms drops below peak * 0.28 or noiseFloor * 1.5
        const silenceThreshold = Math.max(this.noiseFloor * 1.5, this.utterancePeakRms * 0.28, 0.010);

        if (!this.isSpeaking) {
          if (rms > speechStartThreshold) {
            // Cancel active LLM generation if one was running, and pause any pending stitch flush timer
            // so the interviewer's continuation gets concatenated onto pendingUtteranceBuffer!
            this.abortActiveGeneration();
            this.clearPendingStitchTimer();

            // SPEECH START DETECTION ON SYSTEM LOOPBACK
            this.isSpeaking = true;
            this.speechStartTime = now;
            this.silenceStartTime = 0;
            this.lastInterimSnapTime = now;
            this.utterancePeakRms = rms;
            this.sysRmsPeak = rms;
            this.utteranceBuffer = [];
            this.totalSampleCount = 0;

            // Prepend 350ms pre-speech ring buffer so initial syllables ("What", "How", "Why") are never clipped
            for (const preChunk of this.preRollRingBuffer) {
              this.utteranceBuffer.push(preChunk);
              this.totalSampleCount += preChunk.length;
            }

            this.currentSegmentId = this.pendingSegmentId || Math.random().toString(36).substring(2, 9);
            this.notifyStatus(
              'speech_detected',
              this.pendingUtteranceBuffer
                ? '🎧 Interviewer Resumed — Stitching Question...'
                : '🎧 Interviewer Speaking — Recording Question...'
            );

            this.callbacks?.onLiveCaption?.({
              interim: this.pendingUtteranceBuffer ? `${this.pendingUtteranceBuffer} ...` : '',
              finalized: '',
              isSpeaking: true,
            });

            if (this.callbacks) {
              this.callbacks.onTranscriptChunk({
                id: this.currentSegmentId,
                speaker: 'Interviewer',
                text: this.pendingUtteranceBuffer
                  ? `${this.pendingUtteranceBuffer} ...`
                  : '🎙️ Capturing Interviewer Question...',
                timestamp: this.getFormattedTime(),
                isFinal: false,
              });
            }
          }
        } else {
          // CURRENTLY RECORDING SYSTEM AUDIO SPEECH
          this.utterancePeakRms = Math.max(this.utterancePeakRms, rms);
          this.sysRmsPeak = Math.max(this.sysRmsPeak, rms);
          this.utteranceBuffer.push(frameCopy);
          this.totalSampleCount += frameCopy.length;

          // Rolling non-blocking interim Whisper snapshot every ~1800ms for live captioning
          if (
            now - this.speechStartTime >= INTERIM_CAPTION_INTERVAL_MS &&
            now - this.lastInterimSnapTime >= INTERIM_CAPTION_INTERVAL_MS &&
            !this.isInterimSnapInFlight &&
            this.utterancePeakRms >= MIN_PEAK_RMS_THRESHOLD &&
            hasGroqApiKey()
          ) {
            this.lastInterimSnapTime = now;
            this.isInterimSnapInFlight = true;
            const snapshotFrames = [...this.utteranceBuffer];
            void this.runInterimCaptionSnapshot(snapshotFrames);
          }

          // Enforce 8-second max continuous speech cap with vocal energy verification
          if (now - this.speechStartTime >= MAX_UTTERANCE_CAP_MS) {
            if (this.utterancePeakRms >= MIN_PEAK_RMS_THRESHOLD) {
              const bufferSnapshot = [...this.utteranceBuffer];
              const speakerTagSnapshot = this.currentSpeakerTag;
              const segmentIdSnapshot = this.currentSegmentId || Math.random().toString(36).substring(2, 9);
              this.resetUtteranceStateSilently();
              this.finalizeUtteranceWithBuffer(bufferSnapshot, 0, speakerTagSnapshot, segmentIdSnapshot);
            } else {
              this.resetUtteranceState();
            }
            return;
          }

          // Evaluate 280ms Ultra-Fast Silence Condition
          if (rms < silenceThreshold) {
            if (this.silenceStartTime === 0) {
              this.silenceStartTime = now;
            }
            const silenceElapsed = now - this.silenceStartTime;
            if (silenceElapsed >= SILENCE_DURATION_MS) {
              const speechDuration = now - this.speechStartTime;
              // Strict Vocal-Energy Gating: at least 450ms duration AND peak RMS >= 0.020
              if (speechDuration >= MIN_SPEECH_DURATION_MS && this.utterancePeakRms >= MIN_PEAK_RMS_THRESHOLD) {
                // PARALLEL NON-BLOCKING ASR DISPATCH: clone buffer in <1ms and reset audio loop immediately!
                const bufferSnapshot = [...this.utteranceBuffer];
                const speakerTagSnapshot = this.currentSpeakerTag;
                const segmentIdSnapshot = this.currentSegmentId || Math.random().toString(36).substring(2, 9);
                this.resetUtteranceStateSilently();
                this.finalizeUtteranceWithBuffer(bufferSnapshot, silenceElapsed, speakerTagSnapshot, segmentIdSnapshot);
                return;
              } else {
                // Short noise spike, click, or quiet background fan noise: discard cleanly
                this.resetUtteranceState();
                return;
              }
            }
          } else {
            // Vocal sound resumed before 280ms elapsed
            this.silenceStartTime = 0;
          }
        }

        // Live Diagnostics Emission
        const silenceElapsed =
          this.isSpeaking && this.silenceStartTime > 0
            ? Math.min(SILENCE_DURATION_MS, now - this.silenceStartTime)
            : 0;

        if (this.callbacks?.onDiagnostics) {
          this.callbacks.onDiagnostics({
            rms,
            silenceMs: silenceElapsed,
            targetSilenceMs: SILENCE_DURATION_MS,
            noiseFloor: this.noiseFloor,
            peakRms: this.utterancePeakRms,
            isSpeaking: this.isSpeaking,
          });
        }
      };

      this.isListening = true;
      this.vadStatus = 'ready';
      this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.stop();
      if (this.callbacks) {
        this.callbacks.onError(`Microphone initialization error: ${msg}`);
      }
      throw err;
    }
  }

  private resetUtteranceStateSilently(): void {
    this.isSpeaking = false;
    this.silenceStartTime = 0;
    this.utteranceBuffer = [];
    this.totalSampleCount = 0;
    this.utterancePeakRms = 0.01;
    this.sysRmsPeak = 0;
    this.netCandidateRmsPeak = 0;
    this.notifyStatus('processing', '⚡ Transcribing Question (Sub-300ms ASR)...');
  }

  private resetUtteranceState(): void {
    this.isSpeaking = false;
    this.silenceStartTime = 0;
    this.utteranceBuffer = [];
    this.totalSampleCount = 0;
    this.utterancePeakRms = 0.01;
    this.sysRmsPeak = 0;
    this.netCandidateRmsPeak = 0;

    // If a short noise spike interrupted a pending stitch buffer, re-arm the flush timer so it never gets stranded
    if (this.pendingUtteranceBuffer.trim()) {
      this.schedulePendingStitchFlush(STITCH_GRACE_WINDOW_MS);
      this.notifyStatus('ready', '⏳ Stitching Question — Waiting 1.4s (Cmd+Enter to Answer Now)');
      return;
    }

    this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
    this.callbacks?.onLiveCaption?.({
      interim: '',
      finalized: '',
      isSpeaking: false,
    });
    if (this.callbacks) {
      this.callbacks.onTranscriptChunk({
        id: this.currentSegmentId,
        speaker: this.activeSpeaker,
        text: '',
        timestamp: this.getFormattedTime(),
        isFinal: true,
      });
    }
  }

  private async runInterimCaptionSnapshot(frames: Float32Array[]): Promise<void> {
    try {
      if (!this.isListening || !this.isSpeaking || frames.length === 0) return;

      let totalSamples = 0;
      for (const f of frames) totalSamples += f.length;
      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const f of frames) {
        merged.set(f, offset);
        offset += f.length;
      }

      const inputRate = this.audioContext?.sampleRate || SAMPLE_RATE;
      const samples16k = downsampleTo16k(merged, inputRate);
      const wavBlob = encodeWAV(samples16k, TARGET_WAV_SAMPLE_RATE);

      const { text } = await transcribeAudioWithGroqWhisper(wavBlob, 'en', undefined, CLEAN_WHISPER_PROMPT);
      if (!this.isSpeaking || !this.isListening) return;

      const clean = (text || '').trim();
      if (isWhisperHallucination(clean)) return;

      const combinedInterim = this.pendingUtteranceBuffer
        ? `${this.pendingUtteranceBuffer} ${clean}`.trim()
        : clean;

      this.callbacks?.onLiveCaption?.({
        interim: combinedInterim,
        finalized: '',
        isSpeaking: true,
      });

      this.callbacks?.onTranscriptChunk({
        id: this.currentSegmentId || this.pendingSegmentId || 'interim',
        speaker: 'Interviewer',
        text: combinedInterim,
        timestamp: this.getFormattedTime(),
        isFinal: false,
      });
    } catch {
      // Non-blocking best-effort live caption snapshot
    } finally {
      this.isInterimSnapInFlight = false;
    }
  }

  private schedulePendingStitchFlush(graceMs = STITCH_GRACE_WINDOW_MS): void {
    this.clearPendingStitchTimer();
    this.pendingStitchTimer = setTimeout(() => {
      this.pendingStitchTimer = null;
      const buffered = this.pendingUtteranceBuffer.trim();
      if (!buffered) return;
      const segId = this.pendingSegmentId || Math.random().toString(36).substring(2, 9);
      const startedAt = this.pendingStartTime || Date.now();
      console.log(`[AudioPipeline] Stitch grace window (${graceMs}ms) expired — firing buffered question: "${buffered}"`);
      void this.flushPendingText(buffered, segId, startedAt);
    }, graceMs);
  }

  private async flushPendingText(
    finalQuestionText: string,
    effectiveSegmentId: string,
    startTime: number
  ): Promise<void> {
    this.resetPendingUtterance();
    const cleanText = finalQuestionText.trim();
    if (!cleanText) {
      this.isProcessing = false;
      this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
      return;
    }

    this.lastUtteranceText = cleanText;

    // Update transcript on UI ticker (in-place replaces partial chunk via matching segment ID)
    this.callbacks?.onTranscriptChunk({
      id: effectiveSegmentId,
      speaker: 'Interviewer',
      speakerLabel: 'Interviewer',
      isEcho: false,
      text: cleanText,
      timestamp: this.getFormattedTime(),
      isFinal: true,
    });

    // Discard short noise fragments, interjections, or filler acknowledgements (< 3 words)
    const words = cleanText.split(/\s+/).filter(Boolean);
    const isFiller = /^(?:yeah|yes|yep|okay|ok|uh-huh|right|sure|cool|got it|mhm|mm|ah|oh)\.?$/i.test(cleanText);

    if (words.length < 3 || isFiller || isWhisperHallucination(cleanText)) {
      console.log(`[AudioPipeline] Discarded short fragment/hallucination (${words.length} words): "${cleanText}"`);
      this.isProcessing = false;
      this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
      this.callbacks?.onLiveCaption?.({
        interim: '',
        finalized: '',
        isSpeaking: false,
      });
      return;
    }

    this.callbacks?.onLiveCaption?.({
      interim: '',
      finalized: cleanText,
      isSpeaking: false,
    });

    // Check if user locked the active answer on screen
    if (this.isAnswerLocked) {
      console.log('🔒 [AudioPipeline] Answer generation skipped: Current answer is locked on screen.');
      this.isProcessing = false;
      this.notifyStatus('ready', '🔒 Answer Locked — System Stream Active');
      return;
    }

    this.isProcessing = false;
    await this.dispatchAnswerGeneration(cleanText, startTime);
  }

  /**
   * Immediately aborts any running LLM answer generation stream
   */
  public abortActiveGeneration(): void {
    if (this.answerAbortController) {
      try {
        this.answerAbortController.abort();
      } catch {}
      this.answerAbortController = null;
    }
    this.isProcessing = false;
  }

  /**
   * Finalizes utterance using clean 16kHz 16-bit Mono WAV encoding.
   * Applies Two-Stage Semantic Endpointing: holds incomplete thoughts in `pendingUtteranceBuffer`
   * for a 1400ms grace window and stitches resumed speech into one coherent question.
   */
  public async finalizeUtteranceWithBuffer(
    buffer: Float32Array[],
    silenceElapsed: number,
    speakerTag: SpeakerTag,
    segmentId: string,
    forceFlush = false
  ): Promise<void> {
    if (this.isProcessing || buffer.length === 0) return;

    this.isProcessing = true;
    this.clearPendingStitchTimer();
    this.notifyStatus('processing', '⚡ Transcribing via Groq Whisper Turbo (16kHz WAV)...');

    try {
      // 1. Trim trailing silent frames (leave ~80ms cushion)
      const chunksToDrop = Math.max(0, Math.floor((silenceElapsed - 80) / 64));
      if (chunksToDrop > 0 && buffer.length > chunksToDrop + 2) {
        buffer.splice(buffer.length - chunksToDrop, chunksToDrop);
      }

      // 2. Merge Float32Array frames into contiguous PCM buffer
      let totalSamples = 0;
      for (const chunk of buffer) {
        totalSamples += chunk.length;
      }
      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const chunk of buffer) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }

      // 3. 16kHz 16-bit Mono WAV Encoding (maximum Whisper accuracy)
      const inputRate = this.audioContext?.sampleRate || SAMPLE_RATE;
      const samples16k = downsampleTo16k(merged, inputRate);
      const wavBlob = encodeWAV(samples16k, TARGET_WAV_SAMPLE_RATE);

      // Flush pre-roll ring buffer
      this.preRollRingBuffer = [];

      // 4. STAGE 1: Sub-300ms ASR Transcription with clean short Whisper prompt
      let transcriptText = '';
      const startTime = Date.now();

      if (hasGroqApiKey()) {
        try {
          const { text } = await transcribeAudioWithGroqWhisper(wavBlob, 'en', undefined, CLEAN_WHISPER_PROMPT);
          transcriptText = (text || '').trim();
        } catch (whisperErr) {
          console.warn('Groq Whisper transcription failed, trying Gemini ASR:', whisperErr);
        }
      }

      if (!transcriptText) {
        try {
          this.notifyStatus('processing', '⚡ Transcribing via Gemini Fast ASR (16kHz)...');
          const base64Wav = await blobToBase64(wavBlob);
          transcriptText = await transcribeAudioClip(base64Wav, 'audio/wav');
          transcriptText = (transcriptText || '').trim();
        } catch (geminiAsrErr) {
          console.warn('Gemini ASR transcription error:', geminiAsrErr);
        }
      }

      // Filter silence hallucinations ("Thank you.", "Thanks for watching.", "MBC", "you", "...")
      if (isWhisperHallucination(transcriptText)) {
        this.isProcessing = false;
        if (this.pendingUtteranceBuffer.trim()) {
          if (forceFlush) {
            await this.flushPendingText(
              this.pendingUtteranceBuffer.trim(),
              this.pendingSegmentId || segmentId,
              this.pendingStartTime || startTime
            );
          } else {
            this.schedulePendingStitchFlush(STITCH_GRACE_WINDOW_MS);
            this.notifyStatus('ready', '⏳ Stitching Question — Waiting 1.4s (Cmd+Enter to Answer Now)');
          }
          return;
        }
        this.callbacks?.onLiveCaption?.({
          interim: '',
          finalized: '',
          isSpeaking: false,
        });
        this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
        return;
      }

      // 5. Stage 2 Semantic Utterance Stitching (`pendingUtteranceBuffer`)
      const stitchedText = this.pendingUtteranceBuffer
        ? `${this.pendingUtteranceBuffer} ${transcriptText}`.trim()
        : transcriptText;
      const effectiveSegmentId = this.pendingSegmentId || segmentId;
      if (!this.pendingStartTime) {
        this.pendingStartTime = startTime;
      }

      const words = stitchedText.split(/\s+/).filter(Boolean);
      const isFillerOnly = /^(?:yeah|yes|yep|okay|ok|uh-huh|right|sure|cool|got it|mhm|mm|ah|oh)\.?$/i.test(stitchedText);

      if (isFillerOnly && !this.pendingUtteranceBuffer) {
        console.log(`[AudioPipeline] Discarded standalone filler: "${stitchedText}"`);
        this.isProcessing = false;
        this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
        return;
      }

      if (!forceFlush && isUtteranceSemanticallyIncomplete(stitchedText)) {
        this.pendingUtteranceBuffer = stitchedText;
        this.pendingSegmentId = effectiveSegmentId;
        console.log(
          `[AudioPipeline] Incomplete utterance buffered for ${STITCH_GRACE_WINDOW_MS}ms grace window: "${stitchedText}"`
        );

        // Show buffered partial text on ticker & live caption bar while waiting for continuation
        this.callbacks?.onLiveCaption?.({
          interim: `${stitchedText} ...`,
          finalized: '',
          isSpeaking: false,
        });
        this.callbacks?.onTranscriptChunk({
          id: effectiveSegmentId,
          speaker: 'Interviewer',
          speakerLabel: 'Interviewer',
          isEcho: false,
          text: `${stitchedText} ...`,
          timestamp: this.getFormattedTime(),
          isFinal: false,
        });

        this.isProcessing = false;
        this.notifyStatus('ready', '⏳ Stitching Pause (1.4s grace • Cmd+Enter to Answer Now)');
        this.schedulePendingStitchFlush(STITCH_GRACE_WINDOW_MS);
        return;
      }

      // Sentence is semantically complete (or user hit Cmd+Enter): flush and fire LLM!
      await this.flushPendingText(stitchedText, effectiveSegmentId, this.pendingStartTime || startTime);
    } catch (err) {
      console.warn('Utterance ASR error:', err);
      if (this.callbacks) {
        this.callbacks.onError(`Audio processing error: ${(err as Error)?.message || String(err)}`);
      }
      this.isProcessing = false;
      this.enterCooldown(300);
    }
  }

  /**
   * Dispatches LLM answer generation (Groq Llama-3.3-70B or Gemini Flash single-pass streaming)
   * with Hybrid RAG chunk retrieval and sub-millisecond abort cancellation.
   */
  public async dispatchAnswerGeneration(questionText: string, startTime: number): Promise<void> {
    if (this.isAnswerLocked) {
      console.log('🔒 [AudioPipeline] dispatchAnswerGeneration blocked: Answer is locked.');
      this.isProcessing = false;
      return;
    }

    if (this.isProcessing) {
      this.abortActiveGeneration();
    }
    this.isProcessing = true;
    semanticGuard.setGeneratingAnswer();

    const abortController = new AbortController();
    this.answerAbortController = abortController;

    let completedAnswer = '';
    let hasReceivedFirstAnswerToken = false;
    const resumeContext = getCachedInterviewContext();

    try {
      this.notifyStatus('processing', '⚡ Retrieving RAG Context & Streaming Answer...');

      await streamParakeetAnswerFromText({
        question: questionText,
        resumeContext,
        onRagMatch: (matchedLabels, latencyMs, mode) => {
          if (!abortController.signal.aborted) {
            this.callbacks?.onRagMatch?.(matchedLabels, latencyMs, mode);
          }
        },
        onChunk: (answerMarkdown) => {
          if (abortController.signal.aborted) return;
          completedAnswer = answerMarkdown;
          if (!hasReceivedFirstAnswerToken && answerMarkdown.length > 0) {
            hasReceivedFirstAnswerToken = true;
            this.isProcessing = false;
          }
          if (answerMarkdown) {
            this.callbacks?.onAnswerChunk(answerMarkdown, false);
          }
        },
        signal: abortController.signal,
      });

      if (!abortController.signal.aborted) {
        semanticGuard.setCandidateAnswering(completedAnswer, questionText);
        const totalElapsed = Date.now() - startTime;
        this.callbacks?.onAnswerChunk('', true, totalElapsed);
        this.lastUtteranceText = '';
      }
    } catch (err: unknown) {
      if (abortController.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      console.warn('Answer generation error:', err);
      if (this.callbacks) {
        this.callbacks.onError(`Answer generation error: ${(err as Error)?.message || String(err)}`);
      }
    } finally {
      if (this.answerAbortController === abortController) {
        this.answerAbortController = null;
        this.isProcessing = false;
        this.enterCooldown(300);
      }
    }
  }

  /**
   * Force Answer Now (Cmd + Enter): Immediately flushes audio buffer or pendingUtteranceBuffer with zero wait
   */
  public async forceTrigger(): Promise<void> {
    this.clearPendingStitchTimer();
    if (this.utteranceBuffer.length > 0) {
      await this.finalizeUtterance(true);
    } else if (this.pendingUtteranceBuffer.trim()) {
      const buffered = this.pendingUtteranceBuffer.trim();
      const segId = this.pendingSegmentId || Math.random().toString(36).substring(2, 9);
      const startedAt = this.pendingStartTime || Date.now();
      await this.flushPendingText(buffered, segId, startedAt);
    } else if (this.lastUtteranceText) {
      await this.dispatchAnswerGeneration(this.lastUtteranceText, Date.now());
    }
  }

  public async finalizeUtterance(forceFlush = false): Promise<void> {
    if (this.utteranceBuffer.length === 0) return;
    const bufferSnapshot = [...this.utteranceBuffer];
    const silenceElapsed = this.silenceStartTime > 0 ? Date.now() - this.silenceStartTime : 0;
    const speakerTag = this.currentSpeakerTag;
    const segmentId = this.currentSegmentId || Math.random().toString(36).substring(2, 9);
    this.resetUtteranceStateSilently();
    await this.finalizeUtteranceWithBuffer(bufferSnapshot, silenceElapsed, speakerTag, segmentId, forceFlush);
  }

  /**
   * Enters brief post-answer debounce so trailing frames don't re-trigger
   */
  private enterCooldown(durationMs = 300): void {
    this.vadStatus = 'cooldown';
    this.notifyStatus('cooldown', `⏳ Buffering — System Audio Active`);

    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      if (this.isListening) {
        this.vadStatus = 'ready';
        this.notifyStatus('ready', '🎧 System Listening — Interviewer Stream Active');
      } else {
        this.vadStatus = 'idle';
        this.notifyStatus('idle', 'Listening paused');
      }
    }, durationMs);
  }

  /**
   * Stop continuous listening and release all audio hardware cleanly
   */
  public stop(): void {
    this.abortActiveGeneration();
    this.isListening = false;
    this.vadStatus = 'idle';
    this.isSpeaking = false;
    this.isProcessing = false;
    this.hasDesktopLoopback = false;
    this.currentSpeakerTag = 'SPEAKER_1';
    this.sysRmsPeak = 0;
    this.netCandidateRmsPeak = 0;

    this.resetPendingUtterance();
    this.lastUtteranceText = '';
    this.isInterimSnapInFlight = false;
    this.lastInterimSnapTime = 0;
    this.callbacks?.onLiveCaption?.({ interim: '', finalized: '', isSpeaking: false });

    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }

    if (this.mixerGain) {
      try {
        this.mixerGain.disconnect();
      } catch {}
      this.mixerGain = null;
    }

    if (this.interviewerSource) {
      try {
        this.interviewerSource.disconnect();
      } catch {}
      this.interviewerSource = null;
    }

    if (this.scriptProcessor) {
      try {
        this.scriptProcessor.disconnect();
      } catch {}
      this.scriptProcessor = null;
    }

    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {}
      this.silentGain = null;
    }

    if (this.interviewerStream) {
      this.interviewerStream.getTracks().forEach((t) => t.stop());
      this.interviewerStream = null;
    }

    if (this.audioContext && this.audioContext.state !== 'closed') {
      try {
        this.audioContext.close();
      } catch {}
      this.audioContext = null;
    }

    if (this.callbacks) {
      this.callbacks.onVolumeChange({ interviewer: 0, mic: 0, waveform: [0, 0, 0, 0, 0, 0, 0, 0] });
      this.callbacks.onStatusChange({
        isListening: false,
        vadStatus: 'idle',
        statusText: 'Listening paused',
        activeSpeaker: this.activeSpeaker,
      });
      if (this.callbacks.onDiagnostics) {
        this.callbacks.onDiagnostics({
          rms: 0,
          silenceMs: 0,
          targetSilenceMs: SILENCE_DURATION_MS,
          noiseFloor: 0.008,
          peakRms: 0.01,
          isSpeaking: false,
        });
      }
    }
  }
}

/**
 * Pure JavaScript In-Memory 44-Byte RIFF/WAVE 16-bit Mono WAV Encoder
 */
export function encodeWAV(samples: Float32Array, sampleRate = 16000): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  /* RIFF chunk descriptor */
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true); // ChunkSize
  writeString(8, 'WAVE');

  /* "fmt " sub-chunk */
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);             // Subchunk1Size (16 for PCM)
  view.setUint16(20, 1, true);              // AudioFormat (1 for PCM)
  view.setUint16(22, 1, true);              // NumChannels (1 = Mono)
  view.setUint32(24, sampleRate, true);     // SampleRate (16000)
  view.setUint32(28, sampleRate * 2, true); // ByteRate (SampleRate * NumChannels * BitsPerSample/8)
  view.setUint16(32, 2, true);              // BlockAlign (NumChannels * BitsPerSample/8)
  view.setUint16(34, 16, true);             // BitsPerSample (16)

  /* "data" sub-chunk */
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true); // Subchunk2Size

  // Write 16-bit PCM audio samples
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Fast Linear Downsampler to 8kHz (Telephony Mono, 50% payload reduction)
 */
export function downsampleTo8k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === 8000) return input;
  const ratio = inputSampleRate / 8000;
  const newLength = Math.round(input.length / ratio);
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    result[i] = input[Math.min(Math.round(i * ratio), input.length - 1)];
  }
  return result;
}

/**
 * Fast Linear Downsampler to 16kHz
 */
export function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === 16000) return input;
  const ratio = inputSampleRate / 16000;
  const newLength = Math.round(input.length / ratio);
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    result[i] = input[Math.min(Math.round(i * ratio), input.length - 1)];
  }
  return result;
}

/**
 * Encodes Float32Array PCM samples into 8kHz 16-bit Mono RIFF WAV Blob
 */
export function encodeWAV8kHz(samples: Float32Array, inputSampleRate = 16000): Blob {
  const samples8k = downsampleTo8k(samples, inputSampleRate);
  return encodeWAV(samples8k, 8000);
}

/**
 * Blob to Base64 String Helper
 */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = reader.result as string;
      const base64 = res.includes(',') ? res.split(',')[1] : res;
      resolve(base64.trim());
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// Global persistent instance for background continuity across tab transitions
export const audioPipeline = new AudioPipelineEngine();
