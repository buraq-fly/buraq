// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

interface Option<T> {
  value: T;
  label: string;
}

interface Props<T> {
  id?: string;
  label: string;
  options: Option<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Extra classes for the trigger, such as `word` for a choice set inside a sentence. */
  className?: string;
  /** The narrowest the list may be, for triggers shorter than their options. */
  minWidth?: number;
}

export function Dropdown<T extends string | number>({ id, label, options, value, onChange, className, minWidth = 0 }: Props<T>) {
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef({ text: '', time: 0 });
  const [active, setActive] = useState<number | null>(null);
  const selected = options.findIndex((option) => option.value === value);
  const open = active !== null;
  const index = Math.min(active ?? Math.max(0, selected), options.length - 1);
  const optionId = (i: number) => `${listId}-${i}`;

  useLayoutEffect(() => {
    if (!open || !trigger.current || !list.current) return;
    const button = trigger.current;
    const menu = list.current;
    function position() {
      const box = button.getBoundingClientRect();
      const viewportHeight = document.documentElement.clientHeight;
      if (!box.width || box.bottom < 0 || box.top > viewportHeight) {
        setActive(null);
        return;
      }
      const gap = 6;
      const below = viewportHeight - box.bottom - gap;
      const above = box.top - gap;
      const width = Math.max(box.width, minWidth);
      menu.style.left = `${Math.max(8, Math.min(box.left, document.documentElement.clientWidth - width - 8))}px`;
      menu.style.width = `${width}px`;
      const flip = below < Math.min(menu.scrollHeight, 272) + gap && above > below;
      menu.style.top = flip ? 'auto' : `${box.bottom + gap}px`;
      menu.style.bottom = flip ? `${viewportHeight - box.top + gap}px` : 'auto';
      menu.style.maxHeight = `${Math.max(0, Math.min(272, (flip ? above : below) - gap))}px`;
    }
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !button.contains(event.target) && !menu.contains(event.target)) {
        setActive(null);
      }
    }
    position();
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('scroll', position, true);
    document.addEventListener('transitionend', position, true);
    window.addEventListener('resize', position);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('scroll', position, true);
      document.removeEventListener('transitionend', position, true);
      window.removeEventListener('resize', position);
    };
  }, [open, minWidth]);

  useLayoutEffect(() => {
    const menu = list.current;
    const item = menu?.children[index];
    if (!menu || !item) return;
    const optionBox = item.getBoundingClientRect();
    const menuBox = menu.getBoundingClientRect();
    if (optionBox.top < menuBox.top) menu.scrollTop += optionBox.top - menuBox.top - 4;
    if (optionBox.bottom > menuBox.bottom) menu.scrollTop += optionBox.bottom - menuBox.bottom + 4;
  }, [index, open]);

  function choose(i: number) {
    const option = options[i];
    if (option) onChange(option.value);
    setActive(null);
  }

  function handleKey(event: KeyboardEvent<HTMLButtonElement>) {
    const { key } = event;
    switch (key) {
      case 'Escape':
        if (open) {
          event.preventDefault();
          event.stopPropagation();
          setActive(null);
        }
        return;
      case 'Tab':
        if (open) choose(index);
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (open) choose(index);
        else setActive(Math.max(0, selected));
        return;
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        setActive(open
          ? Math.max(0, Math.min(index + (key === 'ArrowDown' ? 1 : -1), options.length - 1))
          : Math.max(0, selected));
        return;
      case 'Home':
      case 'End':
        event.preventDefault();
        setActive(key === 'Home' ? 0 : options.length - 1);
        return;
    }
    if (key.length !== 1 || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const now = performance.now();
    const char = key.toLocaleLowerCase();
    const prefix = open && now - search.current.time < 600 ? search.current.text + char : char;
    search.current = { text: prefix, time: now };
    const repeated = prefix.split('').every((letter) => letter === char);
    const match = repeated ? char : prefix;
    const start = repeated && open ? index + 1 : 0;
    for (let offset = 0; offset < options.length; offset++) {
      const i = (start + offset) % options.length;
      if (options[i].label.toLocaleLowerCase().startsWith(match)) {
        setActive(i);
        break;
      }
    }
  }

  return (
    <>
      <button
        type="button"
        id={id}
        className={'dropdown-trigger' + (className ? ' ' + className : '')}
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? optionId(index) : undefined}
        ref={trigger}
        onBlur={() => setActive(null)}
        onClick={() => setActive(open ? null : Math.max(0, selected))}
        onKeyDown={handleKey}
      >
        <span>{options[selected]?.label ?? 'Choose…'}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div
          id={listId}
          className="dropdown-options"
          role="listbox"
          aria-label={label}
          ref={list}
          onMouseDown={(event) => event.preventDefault()}
        >
          {options.map((option, i) => (
            <div
              key={option.value}
              id={optionId(i)}
              role="option"
              aria-selected={i === selected}
              className={i === index ? 'highlighted' : undefined}
              onMouseMove={() => setActive(i)}
              onClick={() => {
                choose(i);
                trigger.current?.focus({ preventScroll: true });
              }}
            >
              <span>{option.label}</span>
              {i === selected && <Check size={16} aria-hidden="true" />}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}
