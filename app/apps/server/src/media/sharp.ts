/**
 * sharp, configured for the media module: libvips' operation cache is off. With it on, libvips
 * keeps recently read files open, which on Windows makes deleting or replacing those files fail
 * (EBUSY) — media files are read once per probe or fix, so the cache buys nothing here.
 */
import sharp from 'sharp';

sharp.cache(false);

/**
 * The most pixels an image may have (width × height). No platform takes anything near this
 * (LinkedIn stops at about 36 million), and a small file can declare enormous dimensions: decoding
 * one would take around a gigabyte of memory in the only server process. Every sharp call passes
 * this as `limitInputPixels`, and an image over it is refused when it is uploaded.
 */
export const MAX_IMAGE_PIXELS = 50_000_000;

/** Longest a single image conversion may run. */
export const IMAGE_FIX_TIMEOUT_SECONDS = 60;

export default sharp;
