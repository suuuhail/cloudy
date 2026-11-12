import { AnimatePresence, motion, useReducedMotion } from 'motion/react';

const COLORS = ['var(--cc-violet)', 'var(--cc-cyan)', 'var(--cc-pink)', 'var(--cc-accent-from)', 'var(--cc-accent-to)'];

/**
 * A short particle burst (the Launch button and the subtle "connected" confetti). Decorative; it
 * renders nothing with prefers-reduced-motion. Change `burstKey` to fire again.
 */
export function Burst({ burstKey, count = 14, spread = 70 }: { burstKey: number; count?: number; spread?: number }) {
  const reduce = useReducedMotion();
  if (reduce || burstKey === 0) return null;
  return (
    <span className="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden="true">
      <AnimatePresence>
        {Array.from({ length: count }, (_, i) => {
          const angle = (i / count) * Math.PI * 2 + (burstKey % 7) * 0.3;
          const dist = spread * (0.6 + ((i * 37) % 10) / 25);
          return (
            <motion.span
              key={`${burstKey}-${i}`}
              className="absolute block rounded-full"
              style={{ width: i % 3 === 0 ? 7 : 5, height: i % 3 === 0 ? 7 : 5, backgroundColor: COLORS[i % COLORS.length] }}
              initial={{ x: 0, y: 0, opacity: 1, scale: 1 }}
              animate={{ x: Math.cos(angle) * dist, y: Math.sin(angle) * dist, opacity: 0, scale: 0.4 }}
              transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
            />
          );
        })}
      </AnimatePresence>
    </span>
  );
}
