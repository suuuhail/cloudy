import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDuration } from './AudioSearch';
import { SettingsForm } from './SettingsForm';

const searchAudio = vi.fn();
const searchPlaces = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    searchAudio: (...args: unknown[]) => searchAudio(...args),
    searchPlaces: (...args: unknown[]) => searchPlaces(...args),
  },
}));

const CHANNEL = '11111111-1111-4111-8111-111111111111';
const SUNNY = { id: '587784541076604', type: 'music', title: 'Sunny Days', artist: 'The Examples', username: null, durationMs: 83_400, coverUrl: null, previewUrl: 'https://audio.example.fbcdn.net/p.m4a' };
const NIGHT = { id: '1234', type: 'music', title: 'Night Drive', artist: 'Midnight', username: null, durationMs: 120_000, coverUrl: null, previewUrl: null };
const VOICE = { id: '42', type: 'original_sound', title: 'Original audio', artist: null, username: 'cloudy.demo', durationMs: 15_000, coverUrl: null, previewUrl: null };

/** The server's answers by "type|q" ('music|' = trending music). */
function answer(byKey: Record<string, unknown>): void {
  searchAudio.mockImplementation(async (args: { query?: { type?: string; q?: string } }) => byKey[`${args.query?.type ?? 'music'}|${args.query?.q ?? ''}`] ?? { items: [], note: null });
}

function renderForm(settings: Record<string, unknown>, onChange = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsForm connectorId="instagram" channelId={CHANNEL} settings={settings} onChange={onChange} errors={{}} assets={[]} />
    </QueryClientProvider>,
  );
  return onChange;
}

const box = () => screen.getByPlaceholderText(/search songs or artists/i);

describe('Instagram audio box (platforms/instagram.md §4b)', () => {
  beforeEach(() => {
    searchAudio.mockReset();
    searchPlaces.mockReset();
    searchPlaces.mockResolvedValue({ items: [], note: null });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows for reels only', async () => {
    answer({ 'music|': { items: [SUNNY], note: null } });
    renderForm({ postType: 'image' });
    expect(screen.queryByText('Audio')).toBeNull();
    cleanup();
    renderForm({ postType: 'reel', shareToFeed: true });
    expect(await screen.findByText('Trending on Instagram')).toBeTruthy();
  });

  it('lists trending music; one click picks a track with both volumes at 100', async () => {
    answer({ 'music|': { items: [SUNNY, NIGHT], note: null } });
    const onChange = renderForm({ postType: 'reel', shareToFeed: true });
    const list = await screen.findByRole('list', { name: 'Music' });
    expect(within(list).getByText('The Examples · 1:23')).toBeTruthy();
    // Only tracks with a preview get a play button.
    expect(screen.getAllByRole('button', { name: /preview of/i })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Use Sunny Days by The Examples' }));
    expect(onChange).toHaveBeenCalledWith('audio', { id: SUNNY.id, type: 'music', title: 'Sunny Days', artist: 'The Examples', audioVolume: 100, videoVolume: 100 });
    expect(searchAudio).toHaveBeenCalledWith({ params: { id: CHANNEL }, query: { type: 'music' } });
  });

  it('searches after a pause, and Enter picks the first result', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answer({ 'music|': { items: [SUNNY], note: null }, 'music|night': { items: [NIGHT], note: null } });
    const onChange = renderForm({ postType: 'reel', shareToFeed: true });
    await screen.findByRole('list', { name: 'Music' });
    fireEvent.change(box(), { target: { value: 'night' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(await screen.findByText('Results for “night”')).toBeTruthy();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('audio', expect.objectContaining({ id: NIGHT.id, title: 'Night Drive' }));
    expect(searchAudio).toHaveBeenCalledWith({ params: { id: CHANNEL }, query: { type: 'music', q: 'night' } });
  });

  it('original sounds: the tab switches the search; the account is kept as the artist', async () => {
    answer({ 'music|': { items: [SUNNY], note: null }, 'original_sound|': { items: [VOICE], note: null } });
    const onChange = renderForm({ postType: 'reel', shareToFeed: true });
    await screen.findByRole('list', { name: 'Music' });
    fireEvent.click(screen.getByRole('radio', { name: 'Original sounds' }));
    const list = await screen.findByRole('list', { name: 'Original sounds' });
    expect(within(list).getByText('@cloudy.demo · 0:15')).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: /Use Original audio/ }));
    expect(onChange).toHaveBeenCalledWith('audio', { id: '42', type: 'original_sound', title: 'Original audio', artist: '@cloudy.demo', audioVolume: 100, videoVolume: 100 });
  });

  it("shows Meta's refusal as a note", async () => {
    answer({ 'music|': { items: [], note: 'Instagram did not allow an audio search for this account: Permission missing.' } });
    renderForm({ postType: 'reel', shareToFeed: true });
    expect((await screen.findByRole('status')).textContent).toContain('Instagram did not allow an audio search');
  });

  it('a picked track shows its volumes, which can be changed, and can be removed', () => {
    const value = { id: SUNNY.id, type: 'music', title: 'Sunny Days', artist: 'The Examples', audioVolume: 100, videoVolume: 100 };
    const onChange = renderForm({ postType: 'reel', shareToFeed: true, audio: value });
    expect(screen.getByText('Sunny Days')).toBeTruthy();
    expect(searchAudio).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Original sound volume'), { target: { value: '25' } });
    expect(onChange).toHaveBeenLastCalledWith('audio', { ...value, videoVolume: 25 });
    fireEvent.change(screen.getByLabelText('Music volume'), { target: { value: '70' } });
    expect(onChange).toHaveBeenLastCalledWith('audio', { ...value, audioVolume: 70 });
    fireEvent.click(screen.getByRole('button', { name: 'Remove the audio Sunny Days' }));
    expect(onChange).toHaveBeenLastCalledWith('audio', undefined);
  });

  it('formats track lengths', () => {
    expect(formatDuration(83_400)).toBe('1:23');
    expect(formatDuration(5_000)).toBe('0:05');
    expect(formatDuration(null)).toBeNull();
  });
});
