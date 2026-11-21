import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsForm } from './SettingsForm';

const searchPlaces = vi.fn();
// A reel's form also has the audio box (§4b); it gets an empty list here.
vi.mock('../../lib/api', () => ({ api: { searchPlaces: (...args: unknown[]) => searchPlaces(...args), searchAudio: async () => ({ items: [], note: null }) } }));

const CHANNEL = '11111111-1111-4111-8111-111111111111';
const HOUSTON = { id: '115963528414384', name: 'Houston, Texas', address: 'Texas, United States', checked: true, source: 'preset', nameIsGuess: false };
const HOUSTON_VALUE = { id: '115963528414384', name: 'Houston, Texas', address: 'Texas, United States' };

/** The server's answers by search text ('' = the quick picks). */
function answer(byQuery: Record<string, unknown>): void {
  searchPlaces.mockImplementation(async (args: { query?: { q?: string } }) => byQuery[args.query?.q ?? ''] ?? { items: [], note: null });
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

const box = () => screen.getByPlaceholderText(/type a place/i);

describe('Instagram location box (platforms/instagram.md §4a)', () => {
  beforeEach(() => {
    searchPlaces.mockReset();
  });
  afterEach(() => cleanup());

  it('offers the Houston, Texas preset as a quick pick that sets the location in one click', async () => {
    answer({ '': { items: [HOUSTON], note: null } });
    const onChange = renderForm({ postType: 'reel', shareToFeed: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Use Houston, Texas' }));
    expect(onChange).toHaveBeenCalledWith('location', HOUSTON_VALUE);
    expect(searchPlaces).toHaveBeenCalledWith({ params: { id: CHANNEL } });
  });

  it('typing the name finds the preset at once, and Enter picks it', async () => {
    answer({ '': { items: [HOUSTON], note: null } });
    const onChange = renderForm({ postType: 'image' });
    await screen.findByRole('button', { name: 'Use Houston, Texas' });
    fireEvent.change(box(), { target: { value: 'houston, tex' } });
    expect(within(screen.getByRole('list', { name: 'Places' })).getByText('Houston, Texas')).toBeTruthy();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('location', HOUSTON_VALUE);
  });

  it('adds the places Meta finds after a pause, and saves the chosen one', async () => {
    answer({
      '': { items: [HOUSTON], note: null },
      Gateway: { items: [{ id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India', checked: true, source: 'search', nameIsGuess: false }], note: null },
    });
    const onChange = renderForm({ postType: 'reel', shareToFeed: true });
    fireEvent.change(box(), { target: { value: 'Gateway' } });
    const option = await screen.findByRole('button', { name: /gateway of india/i }, { timeout: 3000 });
    expect(searchPlaces).toHaveBeenCalledWith({ params: { id: CHANNEL }, query: { q: 'Gateway' } });
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledWith('location', { id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India' });
  });

  it('says how to add a place when Meta will not search by name', async () => {
    answer({
      '': { items: [HOUSTON], note: null },
      Dallas: { items: [], note: "Meta doesn't let Cloudy search new places by name for this account. Open the place on Instagram, copy its link, and paste it here." },
    });
    renderForm({ postType: 'image' });
    fireEvent.change(box(), { target: { value: 'Dallas' } });
    expect(await screen.findByText(/copy its link/i, {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Places' })).toBeNull();
  });

  it('a pasted location link Cloudy cannot name: the user names the place before it is used', async () => {
    const link = 'https://www.instagram.com/explore/locations/213385402/';
    answer({ '': { items: [], note: null }, [link]: { items: [{ id: '213385402', name: '', address: null, checked: false, source: 'link', nameIsGuess: true }], note: null } });
    const onChange = renderForm({ postType: 'image' });
    fireEvent.change(box(), { target: { value: link } });
    fireEvent.click(await screen.findByRole('button', { name: /unnamed place/i }, { timeout: 3000 }));
    const use = screen.getByRole('button', { name: /use this place/i }) as HTMLButtonElement;
    expect(use.disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Place name' }), { target: { value: '  Gateway of India ' } });
    fireEvent.click(use);
    expect(onChange).toHaveBeenCalledWith('location', { id: '213385402', name: 'Gateway of India' });
  });

  it('a guessed name from the link is offered for checking, and can be kept with Enter', async () => {
    const link = 'https://www.instagram.com/explore/locations/213385402/gateway-of-india/';
    answer({ '': { items: [], note: null }, [link]: { items: [{ id: '213385402', name: 'Gateway of India', address: null, checked: false, source: 'link', nameIsGuess: true }], note: null } });
    const onChange = renderForm({ postType: 'image' });
    fireEvent.change(box(), { target: { value: link } });
    fireEvent.click(await screen.findByRole('button', { name: /gateway of india/i }, { timeout: 3000 }));
    const name = screen.getByRole('textbox', { name: 'Place name' }) as HTMLInputElement;
    expect(name.value).toBe('Gateway of India');
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('location', { id: '213385402', name: 'Gateway of India' });
  });

  it('shows a chosen place with a way to remove it, and does not search', () => {
    const onChange = renderForm({ postType: 'image', location: { id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India' } });
    expect(screen.getByText('Gateway of India')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /remove the location/i }));
    expect(onChange).toHaveBeenCalledWith('location', undefined);
    expect(searchPlaces).not.toHaveBeenCalled();
  });
});
