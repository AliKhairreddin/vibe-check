import { useEffect, useRef, useState } from 'react';
import { Video } from 'lucide-react';
import { Button } from './ui/button';

type Crop = { left: number; top: number; width: number; height: number };
const full: Crop = { left: 0, top: 0, width: 1, height: 1 };

// Keep the original tab stream in the browser. Only a user-selected crop can be recorded.
export function PreviewCapture({ onReady }: { onReady: (file: File) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const active = useRef<MediaStream | null>(null);
  const recording = useRef<MediaRecorder | null>(null);
  const selection = useRef<{ x: number; y: number } | null>(null);
  const [crop, setCrop] = useState<Crop | null>(null);
  const [phase, setPhase] = useState<'idle' | 'select' | 'record' | 'ready'>('idle');
  const [message, setMessage] = useState('');
  const [clip, setClip] = useState<File>();
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!clip) {
      setUrl('');
      return;
    }
    const object = URL.createObjectURL(clip);
    setUrl(object);
    return () => URL.revokeObjectURL(object);
  }, [clip]);
  function stop() {
    const rec = recording.current;
    recording.current = null;
    if (rec && rec.state !== 'inactive') rec.stop();
    active.current?.getTracks().forEach((t) => t.stop());
    active.current = null;
  }
  useEffect(() => () => stop(), []);
  const enabled =
    typeof MediaRecorder !== 'undefined' &&
    MediaRecorder.isTypeSupported('video/mp4') &&
    !!navigator.mediaDevices?.getDisplayMedia;
  if (!enabled)
    return (
      <p className="text-xs text-muted-foreground">
        This browser requires an existing MP4. Include the complete audio track.
      </p>
    );
  async function choose() {
    setMessage('');
    setClip(undefined);
    setCrop(null);
    try {
      const source = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'browser' },
        audio: true,
        ...{ selfBrowserSurface: 'exclude', systemAudio: 'exclude', surfaceSwitching: 'exclude' },
      });
      active.current = source;
      if (
        !video.current ||
        source.getVideoTracks()[0]?.getSettings().displaySurface !== 'browser' ||
        !source.getAudioTracks().length
      ) {
        stop();
        setMessage('Select only the ad preview tab and enable tab audio.');
        return;
      }
      const lost = () => {
        stop();
        setPhase('idle');
        setMessage('Preview sharing ended. Record the entire ad again.');
      };
      source.getTracks().forEach((t) => (t.onended = lost));
      video.current.srcObject = source;
      await video.current.play();
      setPhase('select');
    } catch {
      stop();
      setMessage('Preview capture was canceled or is unavailable. You can still attach a file.');
    }
  }
  function point(e: React.PointerEvent) {
    const box = e.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    return { x: clamp((e.clientX - box.left) / box.width), y: clamp((e.clientY - box.top) / box.height) };
  }
  function start() {
    const src = video.current;
    const source = active.current;
    if (!src || !source || !crop) return;
    const w = 2 * Math.floor((src.videoWidth * crop.width) / 2),
      h = 2 * Math.floor((src.videoHeight * crop.height) / 2);
    if (w < 96 || h < 96) {
      setMessage('Select a larger video area.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    const draw = () =>
      ctx.drawImage(src, src.videoWidth * crop.left, src.videoHeight * crop.top, w, h, 0, 0, w, h);
    draw();
    const output = canvas.captureStream(24);
    output.addTrack(source.getAudioTracks()[0]);
    try {
      const rec = new MediaRecorder(output, { mimeType: 'video/mp4', videoBitsPerSecond: 1800000 });
      recording.current = rec;
      const chunks: Blob[] = [];
      let size = 0;
      let failed = false;
      rec.ondataavailable = (e) => {
        size += e.data.size;
        if (size > 80 * 1024 * 1024) {
          failed = true;
          if (rec.state === 'recording') rec.stop();
        } else chunks.push(e.data);
      };
      const timer = window.setInterval(draw, 1000 / 24);
      const end = window.setTimeout(() => {
        if (rec.state === 'recording') rec.stop();
      }, 299000);
      rec.onerror = () => {
        failed = true;
        stop();
        setPhase('idle');
        setMessage('Recording failed. Attach the video file instead.');
      };
      rec.onstop = () => {
        clearTimeout(end);
        clearInterval(timer);
        output.getTracks().forEach((t) => t.stop());
        if (recording.current !== rec) return;
        stop();
        if (failed || !size) {
          setMessage('Recording failed or exceeded 80 MB.');
          setPhase('idle');
          return;
        }
        setClip(new File(chunks, 'meta-preview.mp4', { type: 'video/mp4' }));
        setPhase('ready');
      };
      try {
        rec.start(1000);
      } catch (e) {
        clearTimeout(end);
        clearInterval(timer);
        throw e;
      }
      setMessage('');
      setPhase('record');
    } catch {
      output.getTracks().forEach((t) => t.stop());
      stop();
      setPhase('idle');
      setMessage('This browser could not record MP4. Attach an existing file.');
    }
  }
  return (
    <div className="grid min-w-0 gap-2 border-b pb-4">
      {phase === 'idle' && (
        <Button type="button" className="w-fit" variant="outline" onClick={choose}>
          <Video />
          Record preview tab
        </Button>
      )}
      {phase === 'select' && (
        <p className="text-xs">
          Drag over just the ad to crop it. Exclude account details. Keep the preview visible in a separate window
          and play it from the start with sound.
        </p>
      )}
      <div
        hidden={phase !== 'select' && phase !== 'record'}
        className="relative w-full touch-none select-none"
        onPointerDown={(e) => {
          if (phase === 'select') {
            e.currentTarget.setPointerCapture(e.pointerId);
            selection.current = point(e);
            setCrop(null);
          }
        }}
        onPointerMove={(e) => {
          const from = selection.current;
          if (!from || phase !== 'select') return;
          const to = point(e);
          setCrop({
            left: Math.min(from.x, to.x),
            top: Math.min(from.y, to.y),
            width: Math.abs(to.x - from.x),
            height: Math.abs(to.y - from.y),
          });
        }}
        onPointerUp={() => {
          selection.current = null;
        }}
        onPointerCancel={() => {
          selection.current = null;
        }}
      >
        <video className="pointer-events-none block w-full" ref={video} playsInline muted />
        {crop && (
          <span
            className="pointer-events-none absolute border-2 border-blue-400"
            style={{
              left: crop.left * 100 + '%',
              top: crop.top * 100 + '%',
              width: crop.width * 100 + '%',
              height: crop.height * 100 + '%',
            }}
          />
        )}
      </div>
      {phase === 'select' && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={!crop} onClick={start}>
            Start recording
          </Button>
          <Button type="button" variant="outline" onClick={() => setCrop(full)}>
            Use whole preview tab
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              stop();
              setPhase('idle');
            }}
          >
            Cancel
          </Button>
        </div>
      )}
      {phase === 'record' && (
        <Button type="button" variant="destructive" onClick={() => recording.current?.stop()}>
          Stop recording
        </Button>
      )}
      {phase === 'ready' && clip && (
        <>
          <video controls src={url || undefined} className="max-h-64 w-full" />
          <p className="text-xs">
            Check the crop, full duration and audio before attaching. Nothing has been uploaded.
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              onClick={() => {
                onReady(clip);
                setClip(undefined);
                setPhase('idle');
              }}
            >
              Attach recording
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setClip(undefined);
                setPhase('idle');
              }}
            >
              Discard
            </Button>
          </div>
        </>
      )}
      {message && (
        <p role="alert" className="text-xs text-destructive">
          {message}
        </p>
      )}
    </div>
  );
}
