"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  CheckCircle2,
  CircleStop,
  Cpu,
  Expand,
  Maximize2,
  Minimize2,
  Aperture,
  RotateCcw,
  Scan,
  ShieldCheck,
  Shrink,
  TriangleAlert,
  Volume2,
  VolumeX,
} from "lucide-react";

import { useTranslation } from "@/lib/i18n/language-context";
import {
  Badge,
  FieldLabel,
  GlassButton,
  GlassCard,
  GlassInput,
  GlassSelect,
} from "@/components/ui/glass";
import {
  edgeBackend,
  edgeEngineNeedsReload,
  loadWebSession,
  runWebInference,
} from "@/lib/inference/onnx-web";
import { PRODUCT_CATEGORIES, labelFor } from "@/lib/inference/labels";
import { isCategoryAvailable, modelForCategory } from "@/lib/inference/model-registry";
import { DEFAULT_CONFIDENCE, type Detection } from "@/lib/inference/postprocess";
import { playClearTone, playDefectAlert } from "@/lib/inference/alert-sound";
import { severityColor, severityTone } from "@/lib/inference/severity";
import { DetectionTracker, DEFAULT_CONFIRM_FRAMES } from "@/lib/inference/temporal";
import { FULL_FRAME, isDegenerate, isFullFrame, normaliseRoi, type Roi } from "@/lib/inference/roi";
import {
  DEFAULT_MAX_COLOURFULNESS,
  DEFAULT_MAX_SPECULAR_FRACTION,
  DEFAULT_MIN_GRID_PERIODICITY,
  type SuitabilityVerdict,
} from "@/lib/inference/frame-suitability";
import { cn } from "@/lib/utils";
import type { InferenceSession } from "onnxruntime-web";

/** Upload at most one result every this many ms, to protect the plan quota. */
const UPLOAD_THROTTLE_MS = 3000;

/**
 * Minimum time between alert sounds while defects keep appearing.
 *
 * Without this, a defect that sits in frame for several seconds — the normal
 * case, since parts move past a fixed camera at line speed — would re-trigger
 * the tone on every single inference, which is closer to a siren than an
 * alert. A cooldown keeps it "something needs attention" rather than noise an
 * operator learns to tune out.
 */
const ALERT_COOLDOWN_MS = 4000;

/**
 * Sensitivity range shown to the operator.
 *
 * Below DEFAULT_CONFIDENCE, more detections pass the threshold — including
 * fainter, smaller or more ambiguous defects — at the cost of more false
 * positives. This does not change what the model is capable of seeing; it
 * changes how confident it has to be before a detection counts. Lowering it
 * is the honest way to chase "catch the smallest defect" with a fixed model:
 * trade precision for recall, visibly and reversibly, rather than silently.
 */
const MIN_SENSITIVITY = 0.1;
const MAX_SENSITIVITY = 0.75;
const SENSITIVITY_STEP = 0.05;

/**
 * Fraction of the last inference's duration to rest before starting the next.
 *
 * The loop used to chain inferences back to back through
 * requestAnimationFrame. With the WASM proxy worker disabled — which a
 * browser that cannot load the worker requires — inference runs on the main
 * thread, so a 1-2s pass blocks the compositor for its whole duration and the
 * video visibly freezes and smears between inspections, reporting 0 FPS.
 *
 * Resting proportionally rather than by a fixed delay is what makes this work
 * across devices: a fast machine barely pauses, a slow one gets real
 * breathing room, and neither needs a hand-tuned number. The video keeps
 * painting; the cost is a slightly lower inspection rate, which is the right
 * side of that trade — an operator cannot act on inspections faster than they
 * can see the part anyway.
 */
const PAINT_REST_RATIO = 0.6;
const MIN_PAINT_REST_MS = 60;
const MAX_PAINT_REST_MS = 1200;
// Server mode does a network round trip per frame, so pace it generously
// rather than hammering the inference endpoint.
const SERVER_POLL_REST_MS = 900;

const WIDE_KEY = "zemainspect:edge-wide";

/** Operator-facing range for temporal confirmation. */
const MIN_CONFIRM_FRAMES = 1;
const MAX_CONFIRM_FRAMES = 5;

/**
 * Video constraints for a specific camera, or the browser's own default.
 *
 * `facingMode: "environment"` only matters on a device with more than one
 * built-in camera (a phone); on a laptop with one webcam it is a no-op
 * preference. `exact` on deviceId is deliberate, not `ideal`: if the operator
 * picked a specific camera, silently substituting a different one when the
 * chosen device is briefly busy is worse than a clear "camera unavailable"
 * error they can act on.
 */
function videoConstraintsFor(deviceId: string): MediaTrackConstraints {
  return deviceId
    ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
    : { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: { ideal: "environment" } };
}

type Status = "idle" | "loading" | "ready" | "running" | "error";

export function EdgeInspector({ modelUrl }: { modelUrl: string | null }) {
  const { t, language } = useTranslation();

  const videoRef = useRef<HTMLVideoElement>(null);
  const videoContainerRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const workCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sessionRef = useRef<InferenceSession | null>(null);
  const rafRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const lastUploadRef = useRef(0);
  const lastAlertRef = useRef(0);
  const wasFailingRef = useRef(false);
  const runningRef = useRef(false);
  const sensitivityRef = useRef(DEFAULT_CONFIDENCE);
  const soundEnabledRef = useRef(true);
  const roiRef = useRef<Roi>(FULL_FRAME);
  const guardFramesRef = useRef(true);
  const colourLimitRef = useRef(DEFAULT_MAX_COLOURFULNESS);
  const trackerRef = useRef(new DetectionTracker({ confirmFrames: DEFAULT_CONFIRM_FRAMES }));
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const draftRoiRef = useRef<Roi | null>(null);

  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  // Set when the engine wedges past recovery (ORT single-init consumed, or the
  // inference loop failed on every frame): the UI swaps Start for a one-click
  // page reload, the only clean recovery ORT allows.
  const [needsReload, setNeedsReload] = useState(false);
  // A user-facing (selfie) camera is shown mirrored so the operator's motion
  // matches the screen; a rear / line camera is shown as-is. Read from the
  // granted track, not the request — the browser may hand back a different
  // camera than asked for.
  const [mirrored, setMirrored] = useState(false);
  // Server mode uploads each frame to the server for inference instead of
  // running the model in the browser — the fallback for phones that can't
  // download/hold the ~37 MB model + runtime. `serverSuggested` turns on the
  // "try server mode" prompt after an in-browser model load fails.
  const [serverMode, setServerMode] = useState(false);
  const [serverSuggested, setServerSuggested] = useState(false);
  const [detections, setDetections] = useState<Detection[]>([]);
  const [latency, setLatency] = useState(0);
  const [fps, setFps] = useState(0);
  const [lineId, setLineId] = useState("");
  const [category, setCategory] = useState<(typeof PRODUCT_CATEGORIES)[number]>("steel");
  const [upload, setUpload] = useState(true);
  const [sensitivity, setSensitivity] = useState(DEFAULT_CONFIDENCE);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [wide, setWide] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [loadingElapsedSec, setLoadingElapsedSec] = useState(0);
  const [confirmFrames, setConfirmFrames] = useState(DEFAULT_CONFIRM_FRAMES);
  const [guardFrames, setGuardFrames] = useState(true);
  const [roi, setRoi] = useState<Roi>(FULL_FRAME);
  const [draftRoi, setDraftRoi] = useState<Roi | null>(null);
  const [unsuitable, setUnsuitable] = useState<SuitabilityVerdict | null>(null);
  const [colourLimit, setColourLimit] = useState(DEFAULT_MAX_COLOURFULNESS);
  /**
   * "" means "let the browser pick" (its own default camera). A factory PC
   * commonly has more than one video input attached — a laptop's built-in
   * webcam plus a USB capture card feeding an existing line camera, for
   * instance — and the browser's own default is not necessarily the one
   * pointed at the part.
   */
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState("");

  /*
   * Device labels are blank until camera permission has been granted at
   * least once in this origin — a browser privacy protection, not a bug —
   * so this is called again after every successful getUserMedia to pick up
   * real names ("Logitech BRIO", "USB Video Device") once they become
   * available, not just on mount.
   */
  const refreshCameraList = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setCameras(devices.filter((d) => d.kind === "videoinput"));
    } catch {
      // Some locked-down browsers refuse enumeration outright; the picker
      // just falls back to "default camera" in that case.
    }
  }, []);

  // Re-enumerate whenever a camera is plugged in or unplugged — a USB
  // capture card appearing mid-session on a factory PC is a real scenario,
  // not an edge case, and the picker should notice without a page reload.
  useEffect(() => {
    void refreshCameraList();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices) return;
    mediaDevices.addEventListener("devicechange", refreshCameraList);
    return () => mediaDevices.removeEventListener("devicechange", refreshCameraList);
  }, [refreshCameraList]);

  useEffect(() => {
    sensitivityRef.current = sensitivity;
  }, [sensitivity]);
  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);
  useEffect(() => {
    roiRef.current = roi;
  }, [roi]);
  useEffect(() => {
    draftRoiRef.current = draftRoi;
  }, [draftRoi]);
  useEffect(() => {
    guardFramesRef.current = guardFrames;
  }, [guardFrames]);
  useEffect(() => {
    colourLimitRef.current = colourLimit;
  }, [colourLimit]);

  /*
   * Rebuild the tracker when the confirmation depth changes rather than
   * mutating it: half-accumulated hit counts measured against the old
   * threshold would either confirm instantly or never, depending on which
   * way the operator moved the slider.
   */
  useEffect(() => {
    trackerRef.current = new DetectionTracker({ confirmFrames });
  }, [confirmFrames]);

  // Read the saved layout preference after mount, same reasoning as the
  // sidebar's collapsed state: the server can't know it, so matching the
  // server's render (not wide) on first paint avoids a hydration mismatch.
  useEffect(() => {
    try {
      setWide(localStorage.getItem(WIDE_KEY) === "1");
    } catch {
      // No storage available — default layout is fine.
    }
  }, []);

  const toggleWide = () => {
    setWide((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WIDE_KEY, next ? "1" : "0");
      } catch {
        // Nothing to persist to; the toggle still works for this session.
      }
      return next;
    });
  };

  /*
   * A ticking counter while the model loads, not a bare spinner.
   *
   * A first-time load genuinely runs to 30-40+ seconds on a real network —
   * onnxruntime-web's published WebGPU bundle always downloads and compiles a
   * ~26 MB WASM runtime, a fixed cost of the library itself, not something
   * this app's own network speed or code can shrink. A silent spinner for
   * that long reads as frozen; a number that keeps moving reads as working.
   */
  useEffect(() => {
    if (status !== "loading") {
      setLoadingElapsedSec(0);
      return;
    }
    const started = Date.now();
    const id = setInterval(() => setLoadingElapsedSec(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(id);
  }, [status]);

  // Reflect real browser fullscreen state, including exits the operator
  // triggers with Esc rather than this component's own button.
  useEffect(() => {
    const onChange = () =>
      setIsFullscreen(document.fullscreenElement === videoContainerRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await videoContainerRef.current?.requestFullscreen();
      }
    } catch {
      // Some browsers refuse fullscreen outside a few specific gestures, or
      // it's disabled by policy — the button simply does nothing rather than
      // throwing into the inspection loop.
    }
  }, []);

  /**
   * Map a pointer position to normalised video coordinates.
   *
   * The video is `object-contain`, so it is letterboxed inside its container
   * whenever their aspect ratios differ — the displayed picture is not the
   * element's box. Measuring against the container instead of the actual
   * painted area would skew every ROI by the size of the letterbox bars, and
   * the crop would quietly not be where the operator drew it.
   */
  const pointerToVideo = useCallback((event: React.PointerEvent): { x: number; y: number } | null => {
    const container = videoContainerRef.current;
    const video = videoRef.current;
    if (!container || !video || !video.videoWidth || !video.videoHeight) return null;

    const rect = container.getBoundingClientRect();
    const videoAspect = video.videoWidth / video.videoHeight;
    const boxAspect = rect.width / rect.height;

    let renderedW = rect.width;
    let renderedH = rect.height;
    if (boxAspect > videoAspect) renderedW = rect.height * videoAspect;
    else renderedH = rect.width / videoAspect;

    const offsetX = (rect.width - renderedW) / 2;
    const offsetY = (rect.height - renderedH) / 2;

    const rawX = (event.clientX - rect.left - offsetX) / renderedW;
    const y = (event.clientY - rect.top - offsetY) / renderedH;
    // The preview (and overlay) are CSS-mirrored for a front camera, so a tap
    // on the visual right is the raw frame's left — flip x back into raw-frame
    // space, which is what inference crops and the mask is drawn in.
    const x = mirrored ? 1 - rawX : rawX;
    return { x: Math.min(Math.max(x, 0), 1), y: Math.min(Math.max(y, 0), 1) };
  }, [mirrored]);

  const onRoiPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      /*
       * The overlay controls (snapshot, fullscreen) live inside this same
       * container, so without this a pointerdown on one of them is captured
       * by the ROI drag and the button's click never fires at all — the
       * operator presses Save and silently gets nothing.
       */
      if ((event.target as HTMLElement).closest("button")) return;

      const point = pointerToVideo(event);
      if (!point) return;
      // Capture so a drag that leaves the element still tracks and still ends.
      event.currentTarget.setPointerCapture(event.pointerId);
      dragStartRef.current = point;
      setDraftRoi({ x: point.x, y: point.y, width: 0, height: 0 });
    },
    [pointerToVideo],
  );

  const onRoiPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragStartRef.current;
      if (!start) return;
      const point = pointerToVideo(event);
      if (!point) return;
      setDraftRoi({
        x: start.x,
        y: start.y,
        width: point.x - start.x,
        height: point.y - start.y,
      });
    },
    [pointerToVideo],
  );

  const onRoiPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragStartRef.current;
      dragStartRef.current = null;
      if (!start) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);

      setDraftRoi((draft) => {
        if (!draft) return null;
        const next = normaliseRoi(draft);
        // A click rather than a drag: treat as "clear the ROI", which is the
        // intuitive result of tapping the picture, not a 2-pixel crop.
        setRoi(isDegenerate(next) ? FULL_FRAME : next);
        return null;
      });
      // A new region is a new scene; previous confirmation progress is not
      // about the part now under inspection.
      trackerRef.current.reset();
    },
    [],
  );

  /**
   * Composite the current frame with its overlay into a single annotated PNG.
   *
   * The video and the boxes live in two separate elements, so "the picture the
   * operator is looking at" does not exist as one image anywhere until it is
   * built here. A caption strip is burned in rather than left as metadata: a
   * PNG dropped into a supplier email or a scrap report has to carry its own
   * line, timestamp and verdict, because the surrounding context never travels
   * with the file.
   */
  const composeSnapshot = useCallback((): string | null => {
    const video = videoRef.current;
    const overlay = overlayRef.current;
    if (!video || !video.videoWidth) return null;

    const width = video.videoWidth;
    const height = video.videoHeight;
    const captionHeight = Math.max(28, Math.round(height / 22));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height + captionHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    // Mirror the frame and its boxes together when the preview is mirrored, so
    // the saved picture matches what the operator was actually looking at. The
    // caption below is drawn after restore, so its text is never flipped.
    if (mirrored) {
      ctx.save();
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, width, height);
    // The overlay canvas is already at native frame resolution, so this lands
    // pixel-for-pixel over the frame with no rescaling.
    if (overlay && overlay.width > 0) ctx.drawImage(overlay, 0, 0, width, height);
    if (mirrored) ctx.restore();

    ctx.fillStyle = "#0b1220";
    ctx.fillRect(0, height, width, captionHeight);

    const fontSize = Math.max(12, Math.round(captionHeight * 0.48));
    ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
    ctx.textBaseline = "middle";

    const verdict = unsuitable
      ? t(`edge.unsuitable_${unsuitable.reason ?? "colour"}`)
      : detections.length > 0
        ? t("edge.statusFail")
        : t("edge.statusPass");
    ctx.fillStyle = unsuitable ? "#fbbf24" : detections.length > 0 ? "#f85149" : "#3fb950";
    ctx.fillText(verdict, fontSize * 0.6, height + captionHeight / 2);

    const meta = [
      lineId || t("dashboard.line"),
      t(`categories.${category}`),
      new Date().toLocaleString(language === "zh" ? "zh-CN" : "en-GB"),
    ].join("  ·  ");
    ctx.fillStyle = "#94a3b8";
    ctx.font = `${fontSize}px system-ui, sans-serif`;
    const metaWidth = ctx.measureText(meta).width;
    ctx.fillText(meta, Math.max(0, width - metaWidth - fontSize * 0.6), height + captionHeight / 2);

    return canvas.toDataURL("image/png");
  }, [t, language, detections, unsuitable, lineId, category, mirrored]);

  const [snapshotState, setSnapshotState] = useState<
    { kind: "idle" } | { kind: "saving" } | { kind: "saved"; url: string | null } | { kind: "error"; message: string }
  >({ kind: "idle" });

  const captureSnapshot = useCallback(async () => {
    const dataUrl = composeSnapshot();
    if (!dataUrl) {
      setSnapshotState({ kind: "error", message: t("edge.snapshotNoFrame") });
      return;
    }

    /*
     * Download first, upload second. The local copy is the part the operator
     * is guaranteed to get: it needs no token, no network and no plan, so a
     * cloud archive that is unconfigured or unreachable must never cost them
     * the frame they just tried to keep.
     */
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `zemainspect-${lineId ? lineId.replace(/\s+/g, "-") + "-" : ""}${stamp}.png`;
    // Must be in the document: a click on a detached anchor is ignored for
    // downloads in Chromium, so the operator would press the button and
    // silently get nothing.
    document.body.appendChild(link);
    link.click();
    link.remove();

    setSnapshotState({ kind: "saving" });
    try {
      const res = await fetch("/api/edge/snapshot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: dataUrl }),
      });
      const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (res.ok) setSnapshotState({ kind: "saved", url: body.url ?? null });
      else if (res.status === 503) setSnapshotState({ kind: "saved", url: null });
      else setSnapshotState({ kind: "error", message: body.error ?? t("errors.generic") });
    } catch {
      // Downloaded fine, cloud copy failed — say so precisely rather than
      // implying the whole capture was lost.
      setSnapshotState({ kind: "saved", url: null });
    }
  }, [composeSnapshot, lineId, t]);

  /*
   * The category selects the model, not just a label on the stored result.
   * Before this, choosing 'automotive part' ran the steel weights and
   * reported NEU steel classes on a car part — a dropdown making a claim
   * the system could not honour.
   */
  const activeModel = modelForCategory(category, modelUrl);
  const categoryReady = isCategoryAvailable(category, modelUrl);

  const isFailing = status === "running" && detections.length > 0;

  const stop = useCallback(() => {
    runningRef.current = false;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setStatus("ready");
    setFps(0);
    setDetections([]);
    setUnsuitable(null);
    wasFailingRef.current = false;
    // A new run is a new confirmation sequence; carrying hits across a
    // stop would confirm a stale defect on the first frame back.
    trackerRef.current.reset();

    // The last frame's bounding boxes otherwise linger on screen after the
    // camera has stopped, over a now-frozen video — a stale defect box on a
    // dead feed reads as a detection that is still happening.
    const canvas = overlayRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  }, []);

  // Always release the camera when the operator navigates away.
  useEffect(() => stop, [stop]);

  /**
   * Switch the active camera without tearing down the loaded model — the
   * expensive part. Safe to call whether or not the loop is currently
   * running: if it isn't, this just records the choice for the next Start.
   *
   * Old tracks are stopped only after the new stream is confirmed working:
   * a picked device that is busy or has just been unplugged must not cost
   * the operator the camera they already had running.
   */
  const applyMirrorFromStream = useCallback((stream: MediaStream) => {
    const facing = stream.getVideoTracks()[0]?.getSettings().facingMode;
    setMirrored(facing === "user");
  }, []);

  const switchCamera = useCallback(
    async (deviceId: string) => {
      setSelectedCameraId(deviceId);
      if (!runningRef.current) return;

      try {
        const nextStream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraintsFor(deviceId),
          audio: false,
        });
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = nextStream;
        applyMirrorFromStream(nextStream);
        if (videoRef.current) {
          videoRef.current.srcObject = nextStream;
          await videoRef.current.play();
        }
        // A defect confirmed on the old camera's view has no bearing on
        // what a different physical camera now sees.
        trackerRef.current.reset();
        setDetections([]);
        void refreshCameraList();
      } catch (err) {
        setError(err instanceof Error ? err.message : t("edge.cameraSwitchFailed"));
      }
    },
    [applyMirrorFromStream, refreshCameraList, t],
  );

  const drawOverlay = useCallback(
    (dets: Detection[], width: number, height: number) => {
      const canvas = overlayRef.current;
      if (!canvas) return;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.clearRect(0, 0, width, height);
      const lineWidth = Math.max(2, Math.round(width / 320));

      /*
       * Shade everything outside the region of interest. The operator needs
       * to see at a glance which part of the frame is actually being
       * inspected — an ROI that is silently active is worse than none, since
       * defects outside it are invisible by design and would otherwise look
       * like the detector missing them.
       */
      /*
       * Read the region from refs, not from state closed over by this
       * callback.
       *
       * The inspection loop captures drawOverlay once when start() runs. If
       * this depended on `roi`, a region drawn mid-run would recreate the
       * callback while the loop kept calling the original — so inference
       * (which reads roiRef) would honour the new region while the overlay
       * kept drawing the old one. That is exactly the reported symptom: the
       * operator drags, the sidebar says "Inspecting a region", and no box
       * ever appears; then Clear region leaves the old boxes on screen.
       */
      const activeRoi = draftRoiRef.current ?? roiRef.current;
      if (!isFullFrame(activeRoi)) {
        const safe = normaliseRoi(activeRoi);
        const rx = safe.x * width;
        const ry = safe.y * height;
        const rw = safe.width * width;
        const rh = safe.height * height;

        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, width, height);
        // Reverse-wound inner rect punches a hole via the even-odd rule, so
        // the mask is drawn in one pass rather than as four edge rectangles.
        ctx.moveTo(rx, ry);
        ctx.lineTo(rx, ry + rh);
        ctx.lineTo(rx + rw, ry + rh);
        ctx.lineTo(rx + rw, ry);
        ctx.closePath();
        ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
        ctx.fill("evenodd");
        ctx.restore();

        // Ref, not state — same reason as activeRoi above: this callback is
        // captured once by the running loop and must never close over a value
        // that changes underneath it.
        ctx.strokeStyle = draftRoiRef.current
          ? "rgba(96, 165, 250, 0.95)"
          : "rgba(148, 163, 184, 0.9)";
        ctx.lineWidth = lineWidth;
        ctx.setLineDash([lineWidth * 4, lineWidth * 3]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);
      }
      const cornerLen = Math.max(12, Math.round(width / 40));
      ctx.font = `600 ${Math.max(12, Math.round(width / 44))}px system-ui, sans-serif`;
      ctx.textBaseline = "top";

      for (const det of dets) {
        const [x, y, w, h] = det.bbox;
        const color = severityColor(det.confidence);

        // A faint glass fill inside the box, plus corner brackets rather than
        // a plain rectangle — reads as an active targeting reticle rather
        // than a static outline, and stays legible over a busy background.
        ctx.fillStyle = color.replace(/[\d.]+\)$/, "0.12)");
        ctx.fillRect(x, y, w, h);

        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.lineCap = "round";
        const c = Math.min(cornerLen, w / 2.5, h / 2.5);
        const corners: Array<[number, number, number, number]> = [
          [x, y, 1, 1],
          [x + w, y, -1, 1],
          [x, y + h, 1, -1],
          [x + w, y + h, -1, -1],
        ];
        for (const [cx, cy, dx, dy] of corners) {
          ctx.beginPath();
          ctx.moveTo(cx, cy + c * dy);
          ctx.lineTo(cx, cy);
          ctx.lineTo(cx + c * dx, cy);
          ctx.stroke();
        }

        const text = `${labelFor(det.type, language)} ${Math.round(det.confidence * 100)}%`;
        const metrics = ctx.measureText(text);
        const padding = 5;
        const boxH = Math.max(18, Math.round(width / 30));
        const labelY = Math.max(0, y - boxH);

        ctx.fillStyle = color;
        ctx.fillRect(x, labelY, metrics.width + padding * 2, boxH);
        ctx.fillStyle = "#fff";
        ctx.fillText(text, x + padding, labelY + (boxH - Math.max(12, width / 44)) / 2);
      }
    },
    [language],
  );
  /*
   * Repaint the ROI mask when it changes while the camera is idle. The
   * inspection loop repaints every frame while running, but with no loop
   * there is nothing to show the operator the region they just drew.
   */
  useEffect(() => {
    if (status === "running") return;
    const video = videoRef.current;
    const width = video?.videoWidth || overlayRef.current?.width || 0;
    const height = video?.videoHeight || overlayRef.current?.height || 0;
    if (width > 0 && height > 0) drawOverlay([], width, height);
  }, [roi, draftRoi, status, drawOverlay]);

  /**
   * Server-mode inference loop: upload each frame to /api/edge/inspect and draw
   * the detections it returns. No model downloads to the device, so a phone
   * that cannot run the in-browser model can still inspect. Slower (a round
   * trip per frame) and the frame leaves the device, so this is the fallback,
   * not the default.
   */
  const startServerMode = useCallback(async () => {
    setError(null);
    setNeedsReload(false);
    setServerSuggested(false);
    setStatus("loading");
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error(t("edge.notSupported"));
      const work = workCanvasRef.current ?? (workCanvasRef.current = document.createElement("canvas"));

      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraintsFor(selectedCameraId),
        audio: false,
      });
      void refreshCameraList();
      streamRef.current = stream;
      applyMirrorFromStream(stream);
      const video = videoRef.current;
      if (!video) throw new Error("Video element unavailable");
      video.srcObject = stream;
      await video.play();

      runningRef.current = true;
      wasFailingRef.current = false;
      lastAlertRef.current = 0;
      setFps(0);
      setStatus("running");

      const loop = async () => {
        if (!runningRef.current) return;
        const v = videoRef.current;
        if (v && v.videoWidth > 0) {
          try {
            work.width = v.videoWidth;
            work.height = v.videoHeight;
            work.getContext("2d")?.drawImage(v, 0, 0, work.width, work.height);
            const blob = await new Promise<Blob | null>((resolve) =>
              work.toBlob(resolve, "image/jpeg", 0.7),
            );
            if (!runningRef.current) return;
            if (blob) {
              const form = new FormData();
              form.append("image", blob, "frame.jpg");
              if (lineId) form.append("line_id", lineId);
              form.append("product_category", category);
              form.append("confidence", String(sensitivityRef.current));

              const res = await fetch("/api/edge/inspect", { method: "POST", body: form });
              if (!runningRef.current) return;

              if (res.ok) {
                const data = (await res.json()) as {
                  defects: Detection[];
                  processing_time_ms: number;
                };
                setUnsuitable(null);
                setDetections(data.defects);
                setLatency(data.processing_time_ms);
                drawOverlay(data.defects, v.videoWidth, v.videoHeight);

                const failingNow = data.defects.length > 0;
                const now = Date.now();
                if (failingNow) {
                  if (soundEnabledRef.current && now - lastAlertRef.current > ALERT_COOLDOWN_MS) {
                    lastAlertRef.current = now;
                    playDefectAlert();
                  }
                } else if (wasFailingRef.current && soundEnabledRef.current) {
                  playClearTone();
                }
                wasFailingRef.current = failingNow;
              } else if (res.status === 422) {
                // Same off-distribution guard as the edge path, server-side.
                const data = (await res.json().catch(() => ({}))) as {
                  error?: { reason?: SuitabilityVerdict["reason"] };
                };
                setDetections([]);
                setUnsuitable({
                  suitable: false,
                  reason: data.error?.reason ?? "colour",
                  stats: {
                    colourfulness: 0,
                    brightness: 0,
                    contrast: 0,
                    specularFraction: 0,
                    gridRowPeriodicity: null,
                    gridColPeriodicity: null,
                  },
                });
                drawOverlay([], v.videoWidth, v.videoHeight);
              } else {
                const data = (await res.json().catch(() => ({}))) as {
                  error?: { message?: string };
                };
                setError(data.error?.message ?? `Server error ${res.status}`);
              }
            }
          } catch (err) {
            console.error("Server inference request failed:", err);
          }
        }
        window.setTimeout(() => {
          if (!runningRef.current) return;
          rafRef.current = requestAnimationFrame(() => void loop());
        }, SERVER_POLL_REST_MS);
      };

      void loop();
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : t("edge.noCamera"));
    }
  }, [t, selectedCameraId, refreshCameraList, applyMirrorFromStream, lineId, category, drawOverlay]);

  const start = useCallback(async () => {
    if (serverMode) {
      void startServerMode();
      return;
    }
    if (!activeModel.modelUrl) {
      // Refuse rather than silently inspecting with the wrong weights.
      setStatus("error");
      setError(t("edge.categoryUnavailable", { category: t(`categories.${category}`) }));
      return;
    }
    setError(null);
    setNeedsReload(false);
    setStatus("loading");

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(t("edge.notSupported"));
      }
      if (!workCanvasRef.current) workCanvasRef.current = document.createElement("canvas");

      /*
       * Camera permission and model loading are independent concerns, so
       * request both at once. Sequencing them — model first, camera second —
       * means a slow or failing model load silently withholds the permission
       * prompt an operator is staring at the screen waiting for, which reads
       * as "the browser never asked for my camera" when the real story is
       * "it never got that far."
       *
       * allSettled, NOT all: `Promise.all` rejects the instant either side
       * fails, which orphans whatever the other side produced. When the model
       * failed, that meant a camera stream that had already been granted —
       * hardware light on — was dropped on the floor without ever being
       * attached to the video element OR stopped. The operator saw an active
       * camera light above a black frame, which looks like a broken camera
       * when the real failure was the model. Settling both lets us release
       * the camera deliberately when we can't use it.
       */
      const [cameraResult, sessionResult] = await Promise.allSettled([
        navigator.mediaDevices.getUserMedia({
          video: videoConstraintsFor(selectedCameraId),
          audio: false,
        }),
        sessionRef.current ? Promise.resolve(sessionRef.current) : loadWebSession(activeModel.modelUrl),
      ]);

      // Device labels are blank until permission is granted at least once;
      // now that it has been, the picker can show real names instead of
      // "Camera 1", "Camera 2".
      if (cameraResult.status === "fulfilled") void refreshCameraList();

      if (cameraResult.status === "fulfilled" && sessionResult.status !== "fulfilled") {
        // Never hold a camera we aren't about to draw. Releasing the tracks
        // turns the hardware indicator back off, so the light always tells
        // the truth about whether we are actually capturing.
        cameraResult.value.getTracks().forEach((track) => track.stop());
      }

      if (sessionResult.status === "rejected") throw sessionResult.reason;
      if (cameraResult.status === "rejected") throw cameraResult.reason;

      const stream = cameraResult.value;
      sessionRef.current = sessionResult.value;
      streamRef.current = stream;
      applyMirrorFromStream(stream);

      const video = videoRef.current;
      if (!video) throw new Error("Video element unavailable");
      video.srcObject = stream;
      await video.play();

      runningRef.current = true;
      wasFailingRef.current = false;
      lastAlertRef.current = 0;
      setStatus("running");

      let frames = 0;
      let windowStart = performance.now();
      let lastInferenceMs = 0;
      let consecutiveErrors = 0;

      const loop = async () => {
        if (!runningRef.current) return;
        const session = sessionRef.current;
        const work = workCanvasRef.current;

        if (session && work && video.videoWidth > 0) {
          try {
            const result = await runWebInference(
              session,
              video,
              video.videoWidth,
              video.videoHeight,
              work,
              {
                confidenceThreshold: sensitivityRef.current,
                roi: roiRef.current,
                guardFrames: guardFramesRef.current && activeModel.expectsGreyscale,
                suitability: { maxColourfulness: colourLimitRef.current },
              },
            );
            // A frame came back — the session is alive. Clear the fatal-error
            // streak so a single bad frame never counts toward teardown.
            consecutiveErrors = 0;

            // Stop() can land while this inference call is in flight — it
            // clears the overlay and releases the camera, but this promise
            // still resolves afterwards. Without this check, a frame that
            // finishes after stop redraws a bounding box onto the now-frozen
            // video, which reads as a defect that's still being detected.
            if (!runningRef.current) return;

            setUnsuitable(result.unsuitable);

            /*
             * An unsuitable frame is not a passing inspection — it is no
             * inspection at all. Reset the tracker so the confirmation run is
             * broken rather than resumed: whatever was being tracked before
             * the camera swung off the part is not the same defect if it
             * swings back.
             */
            if (result.unsuitable) {
              trackerRef.current.reset();
              setDetections([]);
              setLatency(result.processingTimeMs);
              lastInferenceMs = result.processingTimeMs;
              drawOverlay([], video.videoWidth, video.videoHeight);
              // Same paced scheduler as the normal path. This branch used to
              // chain rAF directly, which meant a feed the guard rejects on
              // every frame — a colourful scene, exactly the case this
              // branch exists for — never rested at all and starved the
              // compositor, freezing the picture it was trying to explain.
              scheduleNext(lastInferenceMs);
              return;
            }

            // Only defects that have held across consecutive frames get past
            // here; single-frame flickers never reach the operator, the
            // dashboard, or the usage counter.
            const confirmed = trackerRef.current.update(result.detections);

            setDetections(confirmed);
            setLatency(result.processingTimeMs);
            lastInferenceMs = result.processingTimeMs;
            drawOverlay(confirmed, video.videoWidth, video.videoHeight);

            const failingNow = confirmed.length > 0;
            const risingEdge = failingNow && !wasFailingRef.current;
            const now = Date.now();
            if (failingNow) {
              if (soundEnabledRef.current && now - lastAlertRef.current > ALERT_COOLDOWN_MS) {
                lastAlertRef.current = now;
                playDefectAlert();
              }
            } else if (wasFailingRef.current && soundEnabledRef.current) {
              playClearTone();
            }
            wasFailingRef.current = failingNow;

            frames += 1;
            const elapsed = performance.now() - windowStart;
            if (elapsed >= 1000) {
              setFps(Math.round((frames * 1000) / elapsed));
              frames = 0;
              windowStart = performance.now();
            }

            // Capture the annotated frame on the rising edge of a defect — so
            // every new FAIL is stored with its boxes drawn on, even if the
            // throttle would otherwise skip that exact frame — and at the
            // normal throttle the rest of the time. Captured from the video
            // (full frame), not the ROI work canvas, so the boxes (which are
            // in full-frame coordinates) always line up on the saved image.
            if (upload && (risingEdge || Date.now() - lastUploadRef.current > UPLOAD_THROTTLE_MS)) {
              lastUploadRef.current = Date.now();
              void postResult(confirmed, result.processingTimeMs, video, video.videoWidth, video.videoHeight);
            }
          } catch (err) {
            console.error("Edge inference failed:", err);
            consecutiveErrors += 1;
            /*
             * One bad frame is normal. A session that throws on every frame is
             * wedged — a lost WebGPU device, corrupted WASM memory — and the
             * old code swallowed it forever, leaving a frozen "running" screen
             * that no amount of waiting recovered. After a sustained streak,
             * tear down and tell the operator, with a reload as the only clean
             * recovery ORT's single-init runtime allows.
             */
            if (consecutiveErrors >= 6) {
              runningRef.current = false;
              if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
              streamRef.current?.getTracks().forEach((track) => track.stop());
              streamRef.current = null;
              const overlay = overlayRef.current;
              overlay?.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
              setDetections([]);
              setFps(0);
              setStatus("error");
              setError(t("edge.inferenceLost"));
              setNeedsReload(true);
              return;
            }
          }
        }

        scheduleNext(lastInferenceMs);
      };

      /*
       * Yield long enough for the browser to actually paint before the next
       * inference seizes the thread again. setTimeout rather than a bare rAF
       * chain: rAF fires before paint, so chaining straight back into a
       * blocking inference starves the compositor entirely.
       */
      function scheduleNext(inferenceMs: number) {
        const rest = Math.min(
          MAX_PAINT_REST_MS,
          Math.max(MIN_PAINT_REST_MS, inferenceMs * PAINT_REST_RATIO),
        );
        window.setTimeout(() => {
          if (!runningRef.current) return;
          rafRef.current = requestAnimationFrame(() => void loop());
        }, rest);
      }

      const postResult = async (
        dets: Detection[],
        ms: number,
        frameSource: CanvasImageSource,
        sourceWidth: number,
        sourceHeight: number,
      ) => {
        // A small thumbnail only — the full frame stays inside the plant. On a
        // FAIL the confirmed defect boxes are drawn onto it, so the stored
        // image shows WHERE the defect was, letting QA match it to the part on
        // the line later from the dashboard.
        let thumbnail: string | undefined;
        try {
          const thumb = document.createElement("canvas");
          thumb.width = 480;
          thumb.height = 270;
          const tctx = thumb.getContext("2d");
          if (tctx) {
            tctx.drawImage(frameSource, 0, 0, thumb.width, thumb.height);
            if (dets.length > 0 && sourceWidth > 0 && sourceHeight > 0) {
              const sx = thumb.width / sourceWidth;
              const sy = thumb.height / sourceHeight;
              tctx.lineWidth = 2;
              tctx.strokeStyle = "#ef4444";
              tctx.font = "600 12px system-ui, sans-serif";
              tctx.textBaseline = "top";
              for (const det of dets) {
                const [x, y, w, h] = det.bbox;
                const bx = x * sx;
                const by = y * sy;
                tctx.strokeRect(bx, by, w * sx, h * sy);
                const label = `${labelFor(det.type, language)} ${Math.round(det.confidence * 100)}%`;
                const lw = tctx.measureText(label).width + 6;
                const ly = Math.max(0, by - 15);
                tctx.fillStyle = "#ef4444";
                tctx.fillRect(bx, ly, lw, 15);
                tctx.fillStyle = "#fff";
                tctx.fillText(label, bx + 3, ly + 2);
              }
            }
            thumbnail = thumb.toDataURL("image/jpeg", 0.7);
          }
        } catch {
          thumbnail = undefined;
        }

        await fetch("/api/edge/results", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            result: dets.length > 0 ? "FAIL" : "PASS",
            defects: dets,
            product_category: category,
            line_id: lineId || undefined,
            processing_time_ms: ms,
            model_variant: `${activeModel.variant}-${edgeBackend()}`,
            thumbnail,
          }),
        }).catch(() => undefined);
      };

      void loop();
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : t("edge.noCamera"));
      // If ORT's single-init runtime was consumed by this failed attempt, an
      // in-page retry can't work — offer a reload instead of a dead button.
      if (edgeEngineNeedsReload()) setNeedsReload(true);
      // The in-browser model failed — most useful on a phone that can't hold
      // it. Offer server mode, which needs no download.
      setServerSuggested(true);
    }
  }, [activeModel, t, language, drawOverlay, upload, category, lineId, selectedCameraId, refreshCameraList, applyMirrorFromStream, serverMode, startServerMode]);

  if (!modelUrl) {
    return (
      <GlassCard title={t("edge.title")} description={t("edge.subtitle")}>
        <p className="flex items-center gap-2 text-sm text-warn">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
          {t("edge.modelMissing")}
        </p>
      </GlassCard>
    );
  }

  return (
    <GlassCard
      title={t("edge.title")}
      description={t("edge.subtitle")}
      action={
        <div className="flex items-center gap-2">
          <GlassButton
            size="sm"
            variant="ghost"
            onClick={toggleWide}
            aria-label={wide ? t("edge.narrowPanel") : t("edge.widenPanel")}
            title={wide ? t("edge.narrowPanel") : t("edge.widenPanel")}
          >
            {wide ? (
              <Minimize2 className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" aria-hidden />
            )}
          </GlassButton>
          {status === "running" && (
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => setSoundEnabled((v) => !v)}
              aria-label={soundEnabled ? t("edge.muteAlerts") : t("edge.unmuteAlerts")}
              title={soundEnabled ? t("edge.muteAlerts") : t("edge.unmuteAlerts")}
            >
              {soundEnabled ? (
                <Volume2 className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <VolumeX className="h-3.5 w-3.5" aria-hidden />
              )}
            </GlassButton>
          )}
          {status === "running" ? (
            <GlassButton size="sm" variant="danger" onClick={stop}>
              <CircleStop className="h-3.5 w-3.5" aria-hidden />
              {t("edge.stop")}
            </GlassButton>
          ) : needsReload ? (
            <GlassButton size="sm" variant="danger" onClick={() => window.location.reload()}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              {t("edge.reloadPage")}
            </GlassButton>
          ) : (
            <GlassButton
              size="sm"
              onClick={() => void start()}
              loading={status === "loading"}
              disabled={!categoryReady}
              title={categoryReady ? undefined : t("edge.categoryUnavailableShort")}
            >
              <Camera className="h-3.5 w-3.5" aria-hidden />
              {status === "loading"
                ? t("edge.loadingModelElapsed", { seconds: loadingElapsedSec })
                : t("edge.start")}
            </GlassButton>
          )}
        </div>
      }
    >
      <div className={cn("grid gap-4", wide ? "grid-cols-1" : "lg:grid-cols-[2fr_1fr]")}>
        <div
          ref={videoContainerRef}
          onPointerDown={onRoiPointerDown}
          onPointerMove={onRoiPointerMove}
          onPointerUp={onRoiPointerUp}
          onPointerCancel={onRoiPointerUp}
          className={cn(
            "relative touch-none cursor-crosshair overflow-hidden bg-black/80 ring-2 ring-transparent transition-all duration-200",
            isFailing && "animate-pulse ring-fail",
            // In real fullscreen this element becomes the entire viewport —
            // fill that space edge to edge rather than keeping the card's
            // rounded corners and fixed aspect ratio.
            isFullscreen ? "rounded-none" : "rounded-xl",
          )}
        >
          <video
            ref={videoRef}
            playsInline
            muted
            style={mirrored ? { transform: "scaleX(-1)" } : undefined}
            className={cn(
              "w-full object-contain",
              isFullscreen ? "h-dvh max-h-none" : "aspect-video",
            )}
          />
          <canvas
            ref={overlayRef}
            style={mirrored ? { transform: "scaleX(-1)" } : undefined}
            className="pointer-events-none absolute inset-0 h-full w-full object-contain"
          />
          <div className="absolute right-2 bottom-2 flex items-center gap-1.5">
            {status === "running" && (
              <GlassButton
                size="sm"
                variant="ghost"
                onClick={() => void captureSnapshot()}
                loading={snapshotState.kind === "saving"}
                aria-label={t("edge.snapshot")}
                title={t("edge.snapshot")}
                className="bg-black/40 text-white hover:bg-black/60"
              >
                <Aperture className="h-3.5 w-3.5" aria-hidden />
              </GlassButton>
            )}
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => void toggleFullscreen()}
              aria-label={isFullscreen ? t("edge.exitFullscreen") : t("edge.fullscreen")}
              title={isFullscreen ? t("edge.exitFullscreen") : t("edge.fullscreen")}
              className="bg-black/40 text-white hover:bg-black/60"
            >
              {isFullscreen ? (
                <Shrink className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <Expand className="h-3.5 w-3.5" aria-hidden />
              )}
            </GlassButton>
          </div>
          {status === "running" && (
            <>
              <div className="absolute left-2 top-2 flex flex-wrap gap-1.5">
                <Badge tone="accent">
                  <Cpu className="h-3 w-3" aria-hidden /> {serverMode ? t("edge.serverBadge") : edgeBackend()}
                </Badge>
                <Badge>{t("edge.fps", { value: fps })}</Badge>
                <Badge>{t("edge.inferenceMs", { value: latency })}</Badge>
              </div>
              <div className="absolute right-2 top-2">
                {unsuitable ? (
                  <Badge tone="warn" className="px-2.5 py-1 text-xs font-semibold">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                    {t(`edge.unsuitable_${unsuitable.reason ?? "colour"}`)}
                  </Badge>
                ) : isFailing ? (
                  <Badge tone="fail" className="animate-pulse px-2.5 py-1 text-xs font-semibold">
                    <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
                    {t("edge.statusFail")}
                  </Badge>
                ) : (
                  <Badge tone="pass" className="px-2.5 py-1 text-xs font-semibold">
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                    {t("edge.statusPass")}
                  </Badge>
                )}
              </div>
            </>
          )}
        </div>

        <div className="space-y-3">
          {cameras.length > 1 && (
            <div>
              <FieldLabel htmlFor="edge-camera" hint={t("edge.cameraHint")}>
                {t("edge.camera")}
              </FieldLabel>
              <GlassSelect
                id="edge-camera"
                value={selectedCameraId}
                onChange={(event) => void switchCamera(event.target.value)}
              >
                <option value="">{t("edge.defaultCamera")}</option>
                {cameras.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `${t("edge.cameraFallbackLabel")} ${index + 1}`}
                  </option>
                ))}
              </GlassSelect>
            </div>
          )}

          {status !== "running" && (
            <p className="text-xs text-ink-muted">
              {t("edge.cameraTypesHint")}{" "}
              <a
                href="/docs#cameras"
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2 hover:text-ink"
              >
                {t("edge.cameraTypesLink")}
              </a>
            </p>
          )}

          {status !== "running" && (
            <label className="flex items-start gap-2 text-xs text-ink-muted">
              <input
                type="checkbox"
                checked={serverMode}
                onChange={(event) => setServerMode(event.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-white/30 accent-accent"
              />
              <span>{t("edge.serverModeHint")}</span>
            </label>
          )}

          <div>
            <FieldLabel htmlFor="edge-line">{t("dashboard.line")}</FieldLabel>
            <GlassInput
              id="edge-line"
              value={lineId}
              placeholder={t("onboarding.lineNamePlaceholder")}
              onChange={(event) => setLineId(event.target.value)}
            />
          </div>

          <div>
            <FieldLabel htmlFor="edge-category">{t("dashboard.category")}</FieldLabel>
            <GlassSelect
              id="edge-category"
              value={category}
              onChange={(event) =>
                setCategory(event.target.value as (typeof PRODUCT_CATEGORIES)[number])
              }
            >
              {PRODUCT_CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {t(`categories.${value}`)}
                  {isCategoryAvailable(value, modelUrl) ? "" : ` — ${t("edge.noModelSuffix")}`}
                </option>
              ))}
            </GlassSelect>
          </div>

          <div>
            <FieldLabel htmlFor="edge-sensitivity" hint={t("edge.sensitivityHint")}>
              {t("edge.sensitivity")} — {Math.round(sensitivity * 100)}%
            </FieldLabel>
            <input
              id="edge-sensitivity"
              type="range"
              min={MIN_SENSITIVITY}
              max={MAX_SENSITIVITY}
              step={SENSITIVITY_STEP}
              value={sensitivity}
              onChange={(event) => setSensitivity(Number(event.target.value))}
              className="h-2 w-full cursor-pointer accent-[rgb(var(--accent))]"
            />
          </div>

          <div>
            <FieldLabel htmlFor="edge-confirm" hint={t("edge.confirmFramesHint")}>
              {t("edge.confirmFrames", { frames: confirmFrames })}
            </FieldLabel>
            <input
              id="edge-confirm"
              type="range"
              min={MIN_CONFIRM_FRAMES}
              max={MAX_CONFIRM_FRAMES}
              step={1}
              value={confirmFrames}
              onChange={(event) => setConfirmFrames(Number(event.target.value))}
              className="h-2 w-full cursor-pointer accent-[rgb(var(--accent))]"
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-sm text-ink">
              <Scan className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden />
              {isFullFrame(roi) ? t("edge.roiFull") : t("edge.roiActive")}
            </span>
            <GlassButton
              size="sm"
              variant="ghost"
              disabled={isFullFrame(roi)}
              onClick={() => {
                setRoi(FULL_FRAME);
                trackerRef.current.reset();
              }}
            >
              {t("edge.roiClear")}
            </GlassButton>
          </div>
          <p className="-mt-2 text-xs text-ink-muted">{t("edge.roiHint")}</p>

          {/*
            Show the measured number, not just the verdict. "Not a steel
            surface" with no value behind it is unarguable — an operator
            pointing at a real part that gets rejected has no way to tell
            whether they are marginally over the line or nowhere near it, and
            no basis for choosing a threshold. Which number depends on which
            check actually failed — showing the colour reading for a frame
            rejected as glare would tell the operator nothing they can act on.
          */}
          {unsuitable?.reason === "colour" && (
            <p className="rounded-xl bg-warn/10 px-3 py-2 text-xs text-warn">
              {t("edge.unsuitableDetail", {
                measured: unsuitable.stats.colourfulness.toFixed(1),
                limit: colourLimit.toFixed(0),
              })}
            </p>
          )}
          {unsuitable?.reason === "man_made_pattern" && (
            <p className="rounded-xl bg-warn/10 px-3 py-2 text-xs text-warn">
              {t("edge.unsuitableDetailPattern", {
                // Both axes must clear the limit to trigger this reason, so
                // the weaker of the two is the number closer to the edge —
                // the more informative one to show.
                measured: Math.round(
                  Math.min(
                    unsuitable.stats.gridRowPeriodicity ?? 0,
                    unsuitable.stats.gridColPeriodicity ?? 0,
                  ) * 100,
                ),
                limit: Math.round(DEFAULT_MIN_GRID_PERIODICITY * 100),
              })}
            </p>
          )}
          {unsuitable?.reason === "glare" && (
            <p className="rounded-xl bg-warn/10 px-3 py-2 text-xs text-warn">
              {t("edge.unsuitableDetailGlare", {
                measured: Math.round(unsuitable.stats.specularFraction * 100),
                limit: Math.round(DEFAULT_MAX_SPECULAR_FRACTION * 100),
              })}
            </p>
          )}

          {guardFrames && (
            <div>
              <FieldLabel htmlFor="edge-colour-limit" hint={t("edge.colourLimitHint")}>
                {t("edge.colourLimit", { limit: colourLimit })}
              </FieldLabel>
              <input
                id="edge-colour-limit"
                type="range"
                min={4}
                max={60}
                step={2}
                value={colourLimit}
                onChange={(event) => setColourLimit(Number(event.target.value))}
                className="h-2 w-full cursor-pointer accent-[rgb(var(--accent))]"
              />
            </div>
          )}

          {snapshotState.kind === "saved" && (
            <p className="rounded-xl bg-pass/10 px-3 py-2 text-xs text-pass">
              {snapshotState.url ? t("edge.snapshotSavedCloud") : t("edge.snapshotSavedLocal")}
            </p>
          )}
          {snapshotState.kind === "error" && (
            <p className="rounded-xl bg-fail/10 px-3 py-2 text-xs text-fail">
              {snapshotState.message}
            </p>
          )}

          <label className="flex items-start gap-2 text-sm text-ink">
            <input
              type="checkbox"
              checked={guardFrames}
              onChange={(event) => setGuardFrames(event.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-white/40 accent-[rgb(var(--accent))]"
            />
            <span>
              {t("edge.guardFrames")}
              <span className="mt-0.5 block text-xs text-ink-muted">
                {t("edge.guardFramesHint")}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 text-sm text-ink">
            <input
              type="checkbox"
              checked={upload}
              onChange={(event) => setUpload(event.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-white/40 accent-[rgb(var(--accent))]"
            />
            <span>
              {t("edge.uploadResults")}
              <span className="mt-0.5 block text-xs text-ink-muted">
                {t("edge.uploadResultsHint")}
              </span>
            </span>
          </label>

          {detections.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {detections.map((det, index) => (
                <Badge key={index} tone={severityTone(det.confidence)}>
                  {labelFor(det.type, language)} {Math.round(det.confidence * 100)}%
                </Badge>
              ))}
            </div>
          )}

          {status === "loading" && loadingElapsedSec >= 5 && (
            <p className="text-xs text-ink-muted">{t("edge.loadingModelHint")}</p>
          )}

          {error && (
            <p className="flex items-start gap-2 text-sm text-fail">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              {error}
            </p>
          )}

          {serverSuggested && status !== "running" && (
            <div className="rounded-xl border border-accent/30 bg-accent/5 p-3 text-xs text-ink-muted">
              <p className="mb-2">{t("edge.serverModeOffer")}</p>
              <GlassButton
                size="sm"
                onClick={() => {
                  setServerMode(true);
                  void startServerMode();
                }}
              >
                <Cpu className="h-3.5 w-3.5" aria-hidden />
                {t("edge.useServerMode")}
              </GlassButton>
            </div>
          )}
        </div>
      </div>
    </GlassCard>
  );
}
