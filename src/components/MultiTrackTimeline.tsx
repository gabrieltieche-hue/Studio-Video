import React, { useRef, useState } from 'react';
import { ChevronDown, Maximize2 } from 'lucide-react';
import { ShortProject } from '../types/studio';

interface MultiTrackTimelineProps {
  project: ShortProject;
  currentTime: number;
  onSeek: (seconds: number) => void;
}

export const MultiTrackTimeline: React.FC<MultiTrackTimelineProps> = ({
  project,
  currentTime,
  onSeek,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const duration = Math.max(1, project.duration || 1);
  const progressRatio = Math.max(0, Math.min(1, currentTime / duration));

  const motionItems = project.motionTrack || [];
  const layoutItems = project.layoutTrack || [];
  const sfxItems = project.sfxTrack || [];
  const musicName = project.musicTrack?.trackName?.trim();
  const feedbacks = project.feedbacks || [];
  const totalClips = motionItems.length + layoutItems.length + sfxItems.length + (musicName ? 1 : 0);

  const pct = (value: number) => `${Math.max(0, Math.min(100, (value / duration) * 100))}%`;
  const widthPct = (start: number, end: number) => `${Math.max(1.5, Math.min(100, ((end - start) / duration) * 100))}%`;

  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const ratio = Math.max(0, Math.min(1, clickX / rect.width));
    onSeek(ratio * duration);
  };

  return (
    <div className="w-full bg-[#0d0d10] border-t border-zinc-800/80 p-2.5 select-none flex flex-col gap-1.5 shrink-0">
      <div className="flex items-center justify-between text-[11px] text-zinc-400 px-1">
        <div className="flex items-center gap-1.5">
          <button className="flex items-center gap-1 font-semibold text-zinc-300 hover:text-white">
            <ChevronDown className="w-3.5 h-3.5" />
            <span>Timeline</span>
          </button>
          <span className="text-zinc-500 font-mono">{totalClips} élément{totalClips > 1 ? 's' : ''} • {duration.toFixed(1)}s</span>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setZoom(z => Math.max(1, Number((z - 0.5).toFixed(1))))} className="text-zinc-500 hover:text-white text-xs font-mono">-</button>
          <span className="font-mono text-[10px] text-zinc-300">{zoom.toFixed(1)}x</span>
          <button onClick={() => setZoom(z => Math.min(4, Number((z + 0.5).toFixed(1))))} className="text-zinc-500 hover:text-white text-xs font-mono">+</button>
          <button onClick={() => setZoom(1)} className="p-0.5 rounded text-zinc-500 hover:text-white ml-1" title="Réinitialiser le zoom">
            <Maximize2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      <div className="flex overflow-x-auto">
        <div className="w-16 shrink-0 flex flex-col gap-1 text-[9px] font-mono font-semibold text-zinc-500 pt-0.5">
          <div className="h-5 flex items-center">MOTION</div>
          <div className="h-5 flex items-center">LAYOUT</div>
          <div className="h-5 flex items-center">SFX</div>
          <div className="h-5 flex items-center">MUSIC</div>
        </div>

        <div
          ref={containerRef}
          onClick={handleTimelineClick}
          style={{ minWidth: `${zoom * 100}%` }}
          className="flex-1 relative ml-1 bg-zinc-950 rounded-lg border border-zinc-800/80 p-1 flex flex-col gap-1 cursor-pointer overflow-hidden"
        >
          {/* MOTION */}
          <div className="h-5 relative w-full bg-zinc-900/40 rounded overflow-hidden">
            {motionItems.length === 0 ? (
              <span className="px-2 text-[9px] text-zinc-600 font-mono leading-5">Aucune animation placée</span>
            ) : (
              motionItems.map((m) => (
                <div
                  key={m.id}
                  style={{ left: pct(m.start), width: widthPct(m.start, m.end) }}
                  className="absolute top-0 bottom-0 rounded bg-[#2563EB] hover:bg-blue-500 flex items-center px-2 text-[9px] text-white font-mono truncate"
                  title={`${m.name} (${m.start}s - ${m.end}s)`}
                >
                  {m.name}
                </div>
              ))
            )}
          </div>

          {/* LAYOUT */}
          <div className="h-5 relative w-full bg-zinc-900/40 rounded overflow-hidden">
            {layoutItems.map((l) => (
              <div
                key={l.id}
                style={{ left: pct(l.start), width: widthPct(l.start, l.end) }}
                className={`absolute top-0 bottom-0 rounded flex items-center px-2 text-[9px] text-white font-mono truncate ${
                  l.layout === 'split' ? 'bg-[#1D4ED8]' : 'bg-[#15803D]'
                }`}
              >
                {l.layout}
              </div>
            ))}
          </div>

          {/* SFX */}
          <div className="h-5 relative w-full bg-zinc-900/40 rounded overflow-hidden flex items-center">
            {sfxItems.length === 0 ? (
              <span className="px-2 text-[9px] text-zinc-600 font-mono">Aucun SFX</span>
            ) : (
              sfxItems.map((s) => (
                <div
                  key={s.id}
                  style={{ left: pct(s.start) }}
                  className="absolute top-0.5 bottom-0.5 px-1.5 rounded bg-[#C2410C] hover:bg-orange-600 flex items-center text-[8px] text-white font-mono shadow-sm"
                >
                  {s.sound}
                </div>
              ))
            )}
          </div>

          {/* MUSIC */}
          <div className="h-5 relative w-full bg-zinc-900/40 rounded overflow-hidden">
            {musicName ? (
              <div className="absolute inset-0 bg-[#15803D]/60 rounded flex items-center px-2 text-[9px] text-emerald-200 font-mono truncate">
                {musicName} {project.musicTrack?.ducking ? '(ducking)' : ''}
              </div>
            ) : (
              <span className="px-2 text-[9px] text-zinc-600 font-mono leading-5">Aucune musique</span>
            )}
          </div>

          {/* FEEDBACK MARKERS & PLAYHEAD */}
          <div className="h-6 relative w-full bg-zinc-950 rounded flex items-center px-1 overflow-hidden border-t border-zinc-900">
            {feedbacks.map((fb) => (
              <div
                key={fb.id}
                style={{ left: pct(fb.timestamp) }}
                className={`absolute top-1.5 w-2 h-2 -translate-x-1/2 rounded-full ${
                  fb.resolved ? 'bg-emerald-500/70' : 'bg-cyan-400 shadow-[0_0_6px_#38bdf8]'
                }`}
                title={`[${fb.timeFormatted}] ${fb.text}`}
              />
            ))}
            <div
              className="absolute top-0 bottom-0 w-[2px] bg-white shadow-[0_0_8px_#ffffff] z-30 pointer-events-none"
              style={{ left: `${progressRatio * 100}%` }}
            />
          </div>
        </div>
      </div>
    </div>
  );
};
