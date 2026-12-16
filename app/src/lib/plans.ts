// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions, useQuery } from '@tanstack/react-query';
import { request } from './api';
import { keys } from './query/keys';
import { apiOrigin } from './origins';
import { safeHttpsUrl } from './urls';

/** What the server says each plan offers (`GET /v1/plans`). Nothing about plans is built in. */
export interface PlanLimits {
  max_transfer_bytes: number;
  max_ttl_minutes: number;
  max_downloads: number;
  live_bytes: number;
  daily_bytes: number;
  active_uploads: number;
}

export interface Plan {
  id: string;
  name: string;
  limits: PlanLimits;
  price?: { currency: string; monthly: number; yearly: number };
  delivery_recipients: number;
  /** Delivers to the account's own devices. Older servers leave it out. */
  deliver_to_self?: boolean;
  parallel_uploads: number;
  person_check: boolean;
  becomes?: { plan: string; after_days: number };
}

export interface PlanCatalog {
  plans: Plan[];
  /** A page where people can help pay for this server, when it has one. */
  support_url?: string;
}

/** The figures the plan screens use, in the units they show. */
export interface Terms {
  size: number;
  days: number;
  downloads: number;
  dailyGB: number;
  activeGB: number;
  uploads: number;
  inbox: number;
  /** Delivers to its own devices, when it can't deliver to others. */
  toSelf: boolean;
  parallel: number;
}

export interface PlanTerms {
  catalog: PlanCatalog;
  anonymous?: Terms;
  firstWeek?: Terms;
  free?: Terms;
  pro?: Terms;
  /** Present only when this server sells Pro. Amounts in whole currency units. */
  proBilling?: { monthly: number; yearly: number; yearlyMonthly: number; discountPercent: number; currency: string };
  firstWeekDays: number;
}

const gb = (bytes: number) => Math.round(bytes / 1e8) / 10;

function terms(plan: Plan | undefined): Terms | undefined {
  if (!plan) return undefined;
  const l = plan.limits;
  return {
    size: gb(l.max_transfer_bytes),
    days: Math.round((l.max_ttl_minutes / 1440) * 10) / 10,
    downloads: l.max_downloads,
    dailyGB: gb(l.daily_bytes),
    activeGB: gb(l.live_bytes),
    uploads: l.active_uploads,
    inbox: plan.delivery_recipients,
    toSelf: !!plan.deliver_to_self,
    parallel: plan.parallel_uploads,
  };
}

export function toTerms(served: PlanCatalog): PlanTerms {
  // The support page becomes a link, so only an HTTPS address is kept.
  const catalog: PlanCatalog = { ...served, support_url: safeHttpsUrl(served.support_url) };
  const find = (id: string) => catalog.plans.find((p) => p.id === id);
  const pro = find('pro');
  const price = pro?.price;
  const minor = price ? minorUnits(price.currency) : 1;
  const proBilling = price && price.monthly > 0 ? {
    currency: price.currency,
    monthly: price.monthly / minor,
    yearly: price.yearly / minor,
    yearlyMonthly: Math.round((price.yearly / 12 / minor) * 100) / 100,
    discountPercent: Math.round((1 - price.yearly / (price.monthly * 12)) * 100),
  } : undefined;
  return {
    catalog,
    anonymous: terms(find('guest')),
    firstWeek: terms(find('free_new')),
    free: terms(find('free')),
    pro: terms(pro),
    proBilling,
    firstWeekDays: find('free_new')?.becomes?.after_days ?? 7,
  };
}

function minorUnits(currency: string) {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return 10 ** digits;
}

/** A plan figure in gigabytes as people read it: "250 GB", "1 TB", "2.5 TB". */
export function gbText(gb: number) {
  return gb >= 1000 ? `${Math.round(gb / 100) / 10} TB` : `${gb} GB`;
}

/** A price as people read it: "$8", "$9.50", "€96". */
export function money(amount: number, currency = 'USD') {
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency,
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

const KEY = 'buraq-plans:' + apiOrigin;
type Source = () => Promise<PlanCatalog | null>;
let source: Source = () => request<PlanCatalog>('/v1/plans', { credentials: 'omit' });

/** The copy kept from an earlier visit, so plan screens never wait on the network after the first. */
function stored(): PlanTerms | undefined {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as PlanCatalog) : null;
    return parsed && Array.isArray(parsed.plans) ? toTerms(parsed) : undefined;
  } catch {
    return undefined;
  }
}

/** The desktop window fetches through Rust instead of the browser. Call before the first render. */
export function setPlanSource(next: Source) {
  source = next;
}

/**
 * The catalog, fetched once per page. A stored copy from an earlier visit answers at once (as
 * `initialData` dated 0, so it still counts as stale and is replaced when the fresh copy lands);
 * after one successful fetch the catalog stays fresh for the life of the page. When the fetch
 * fails, the stored copy stays on screen. See guides/initial-query-data.md.
 */
export const plansQuery = () =>
  queryOptions({
    queryKey: keys.plans,
    queryFn: async (): Promise<PlanTerms | null> => {
      const catalog = await source();
      // A server with no catalog is an answer, not a failure: asked once per page, as before,
      // rather than again on every reconnect.
      if (!catalog || !Array.isArray(catalog.plans)) return stored() ?? null;
      try {
        localStorage.setItem(KEY, JSON.stringify(catalog));
      } catch {
        // Private windows may refuse storage. The catalog still works for this page.
      }
      return toTerms(catalog);
    },
    initialData: stored,
    initialDataUpdatedAt: 0,
    staleTime: (query) => (query.state.dataUpdatedAt === 0 ? 0 : Infinity),
    gcTime: Infinity,
  });

/** What each plan offers, or null until the first copy arrives (or when none ever does). */
export function usePlans(): PlanTerms | null {
  return useQuery(plansQuery()).data ?? null;
}

/**
 * False while the first catalog request is still out and nothing is stored. A first failure
 * settles it, as before: screens stop waiting while a retry runs in the background.
 */
export function usePlansSettled() {
  const query = useQuery(plansQuery());
  return !query.isPending || query.failureCount > 0;
}
