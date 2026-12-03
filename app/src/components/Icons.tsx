// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 20, children, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function PasskeyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="9.25" cy="8.5" r="3.75" />
      <path d="M3.5 19.25c.6-3.25 2.9-5 5.75-5 1.15 0 2.2.28 3.05.78" />
      <circle cx="17.25" cy="11.5" r="2.65" />
      <path d="M17.25 14.15v6.1m0-2.4h2.25m-2.25-1.9h1.6" />
    </Svg>
  );
}

export function KeyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="9" r="4.5" />
      <path d="m11.6 12.6 8.4 8.4 2-2-2-2 1.1-1.1-2-2-1.1 1.1" />
    </Svg>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="5.5" y="10" width="13" height="11" rx="2.5" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
    </Svg>
  );
}

export function StreamIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none" />
      <path d="M8.6 8.6a4.8 4.8 0 0 0 0 6.8m6.8-6.8a4.8 4.8 0 0 1 0 6.8M5.8 5.8a8.8 8.8 0 0 0 0 12.4m12.4-12.4a8.8 8.8 0 0 1 0 12.4" />
    </Svg>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3 5 6v5.5c0 4.6 3 8.1 7 9.5 4-1.4 7-4.9 7-9.5V6l-7-3Z" />
      <path d="m9.2 12.2 2 2 3.8-4" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 6.5h15M9.5 6.5V4.8a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.7M6.5 6.5l.8 12.4a1.8 1.8 0 0 0 1.8 1.6h5.8a1.8 1.8 0 0 0 1.8-1.6l.8-12.4" />
    </Svg>
  );
}

export function LogOutIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.5 4.5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h3.5M15.5 16l4-4-4-4M19.5 12h-10" />
    </Svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m5.5 12.5 4.2 4.2L18.5 7.5" />
    </Svg>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11.2v4.6M12 8.2h.01" />
    </Svg>
  );
}

export function ArrowRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5 12h14m-5.5-5.5L19 12l-5.5 5.5" />
    </Svg>
  );
}

export function GliderArrow({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 36 16" fill="none" aria-hidden="true">
      <path d="M1.5 8h27" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M23.5 3.25 34.5 8l-11 4.75L26.2 8l-2.7-4.75Z" fill="currentColor" />
    </svg>
  );
}
