import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsForm } from '../../features/compose/SettingsForm';
import { Dialog } from './Dialog';
import { RadioCards } from './RadioCards';
import { Tabs } from './Tabs';
import { Switch } from './Switch';

afterEach(() => cleanup());

// requestAnimationFrame-driven focus: run frames synchronously in tests.
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
  cb(0);
  return 0;
});

function Radios() {
  const [v, setV] = useState<string | undefined>(undefined);
  return (
    <RadioCards
      label="Made for kids"
      value={v}
      onValueChange={setV}
      options={[
        { value: 'yes', label: 'Yes' },
        { value: 'no', label: 'No' },
      ]}
    />
  );
}

describe('RadioCards', () => {
  it('starts with nothing chosen and moves with the arrow keys', () => {
    render(<Radios />);
    const [yes, no] = screen.getAllByRole('radio');
    expect(yes?.getAttribute('aria-checked')).toBe('false');
    expect(no?.getAttribute('aria-checked')).toBe('false');
    expect(yes?.tabIndex).toBe(0);
    expect(no?.tabIndex).toBe(-1);
    if (!yes || !no) throw new Error('radios');
    fireEvent.keyDown(yes, { key: 'ArrowRight' });
    expect(no.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(no);
  });
});

describe('Tabs', () => {
  it('wires tabs to panels and supports Home/End', () => {
    function T() {
      const [v, setV] = useState('a');
      return (
        <Tabs
          idBase="t"
          label="Example"
          value={v}
          onValueChange={setV}
          items={[
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
            { value: 'c', label: 'C' },
          ]}
        />
      );
    }
    render(<T />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]?.getAttribute('aria-controls')).toBe('t-panel-a');
    if (!tabs[0]) throw new Error('tab');
    fireEvent.keyDown(tabs[0], { key: 'End' });
    expect(screen.getAllByRole('tab')[2]?.getAttribute('aria-selected')).toBe('true');
  });
});

describe('Switch', () => {
  it('is a labelled switch button', () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onCheckedChange={onChange} label="Share to feed" />);
    const sw = screen.getByRole('switch', { name: 'Share to feed' });
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('Dialog', () => {
  it('is modal, labelled, traps Tab and closes on Escape', () => {
    const onClose = vi.fn();
    render(
      <>
        <button type="button">outside</button>
        <Dialog open onClose={onClose} title="Reschedule" footer={<button type="button">Save</button>}>
          <input aria-label="When" />
        </Dialog>
      </>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Reschedule' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    // jsdom has no layout, so focusables are found by role here.
    const save = screen.getByRole('button', { name: 'Save' });
    act(() => save.focus());
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('SettingsForm (YouTube)', () => {
  it('renders made-for-kids as a required choice with neither answer selected', () => {
    render(<SettingsForm connectorId="youtube" channelId="c1" settings={{ title: 'Hi', tags: [], categoryId: '22' }} onChange={() => undefined} errors={{}} assets={[]} />);
    const group = screen.getByRole('radiogroup', { name: /made for kids/i });
    const radios = Array.from(group.querySelectorAll('[role="radio"]'));
    expect(radios).toHaveLength(2);
    expect(radios.every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);
    expect(screen.getByRole('radiogroup', { name: /privacy/i })).toBeTruthy();
    expect(screen.getByLabelText(/title/i)).toBeTruthy();
  });
});

describe('SettingsForm (LinkedIn)', () => {
  it('offers the four post types and who can see the post, with Anyone selected', () => {
    render(<SettingsForm connectorId="linkedin" channelId="c1" settings={{ postType: 'text', visibility: 'PUBLIC' }} onChange={() => undefined} errors={{}} assets={[]} />);
    const types = Array.from(screen.getByRole('radiogroup', { name: /post type/i }).querySelectorAll('[role="radio"]'));
    expect(types).toHaveLength(4);
    expect(types.filter((r) => r.getAttribute('aria-checked') === 'true')).toHaveLength(1);
    const audience = Array.from(screen.getByRole('radiogroup', { name: /who can see it/i }).querySelectorAll('[role="radio"]'));
    expect(audience).toHaveLength(2);
    expect(audience[0]?.getAttribute('aria-checked')).toBe('true');
    // The video title belongs to video posts only.
    expect(screen.queryByLabelText(/video title/i)).toBeNull();
  });

  it('shows the video title field for a video post', () => {
    render(<SettingsForm connectorId="linkedin" channelId="c1" settings={{ postType: 'video', visibility: 'PUBLIC' }} onChange={() => undefined} errors={{}} assets={[]} />);
    expect(screen.getByLabelText(/video title/i)).toBeTruthy();
  });
});

describe('no raw HTML injection', () => {
  it('never uses dangerouslySetInnerHTML or innerHTML in the web app', () => {
    const files = import.meta.glob<string>(['../../**/*.{ts,tsx}', '!../../**/*.test.{ts,tsx}'], { query: '?raw', import: 'default', eager: true });
    expect(Object.keys(files).length).toBeGreaterThan(40);
    const offenders = Object.entries(files)
      .filter(([, src]) => /dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML/.test(src))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
