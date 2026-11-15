import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SettingsForm } from './SettingsForm';

const searchPlaces = vi.fn();
vi.mock('../../lib/api', () => ({ api: { searchPlaces: (...args: unknown[]) => searchPlaces(...args) } }));

function renderForm(settings: Record<string, unknown>, onChange = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsForm connectorId="instagram" channelId="11111111-1111-4111-8111-111111111111" settings={settings} onChange={onChange} errors={{}} assets={[]} />
    </QueryClientProvider>,
  );
  return onChange;
}

describe('Instagram location box (platforms/instagram.md §4a)', () => {
  it('searches through the channel after a pause and saves the chosen place', async () => {
    searchPlaces.mockResolvedValue({ items: [{ id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India', checked: true }] });
    const onChange = renderForm({ postType: 'reel', shareToFeed: true });
    fireEvent.change(screen.getByPlaceholderText(/search a place/i), { target: { value: 'Gateway' } });
    const option = await screen.findByRole('button', { name: /gateway of india/i }, { timeout: 3000 });
    expect(searchPlaces).toHaveBeenCalledWith({ params: { id: '11111111-1111-4111-8111-111111111111' }, query: { q: 'Gateway' } });
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledWith('location', { id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India' });
  });

  it('shows a chosen place with a way to remove it, and does not search', () => {
    searchPlaces.mockClear();
    const onChange = renderForm({ postType: 'image', location: { id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India' } });
    expect(screen.getByText('Gateway of India')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /remove the location/i }));
    expect(onChange).toHaveBeenCalledWith('location', undefined);
    expect(searchPlaces).not.toHaveBeenCalled();
  });
});
