/**
 * Motion presets (ui.md §1): springy entrances (stiffness ~300, damping ~24). The app root wraps
 * everything in <MotionConfig reducedMotion="user">, so with prefers-reduced-motion transforms are
 * dropped and only opacity fades remain.
 */
import type { Transition, Variants } from 'motion/react';

export const SPRING: Transition = { type: 'spring', stiffness: 300, damping: 24 };
export const SPRING_SOFT: Transition = { type: 'spring', stiffness: 220, damping: 26 };
export const FADE: Transition = { duration: 0.18, ease: [0.22, 1, 0.36, 1] };

/** Card / list item entrance. */
export const riseIn: Variants = {
  hidden: { opacity: 0, y: 10, scale: 0.98 },
  show: { opacity: 1, y: 0, scale: 1, transition: SPRING },
  exit: { opacity: 0, y: -6, scale: 0.98, transition: FADE },
};

/** Staggered children container. */
export const stagger: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.04 } },
};

/** Timeline entries slide in from the left. */
export const slideIn: Variants = {
  hidden: { opacity: 0, x: -14 },
  show: { opacity: 1, x: 0, transition: SPRING },
};
