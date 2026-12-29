import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AccountListItem, type AccountObject, type Contact, type ContactWriteInput,
  type OpportunityListItem, type OpportunityListQuery, type TenderRadarClient,
} from '@sparkii/connectors';
import { formatIfMatch } from '@sparkii/connectors/src/tender-radar/index.js';
import { DecisionCard, StatusSlot } from '../../../../shared/feedback/index.js';
import { TenderRadarError, describeError } from '../api-client.js';
import { createWriteGate } from '../write-gate.js';
import {
  ACCOUNT_EMPTY_HINT, ACCOUNT_ORIGINAL_BUYER_NOTE, accountListCols,
  applyContactWriteLocal, creditCodeMissingMarker, formatWhen, opportunityTitle, opportunityUpdatedAt,
  opportunityClientCol, stageFromStatusMirror, stageLabel,
} from '../model.js';
import { ConfirmModal } from './radar-forms.js';
import { Icon } from './icons.js';

interface ErrorInfo { code?: string; message: string; status?: number }
interface ContactForm { name: string; title: string; phone: string; email: string; wechat: string; isPrimary: boolean; note: string }
const EMPTY_FORM: ContactForm = { name: '', title: '', phone: '', email: '', wechat: '', isPrimary: false, note: '' };

interface PendingContactWrite {
  mode: 'create' | 'update';
  contactId?: string;
  form: ContactForm;
  expectedRevision: number;
  expectedAccountRevision: number;
  idempotencyKey: string;
}

interface ContactWriteCard {
  code: string;
  title: string;
  detail?: string;
  body?: string;
  retryable?: boolean;
}

function forbiddenReadCodeOf(reason: unknown): string | undefined {
  if (reason instanceof TenderRadarError && (reason.code === 'FORBIDDEN' || reason.code === 'ACCESS_DISABLED')) return reason.code;
  if (reason && typeof reason === 'object' && (reason as { status?: unknown }).status === 403) return 'FORBIDDEN';
  return undefined;
}

function networkCode(code?: string): boolean {
  return code === 'TRANSPORT_ERROR' || code === 'TIMEOUT';
}

function withPrefix(prefix: string, message: string): string {
  return message.startsWith(prefix) ? message : `${prefix}${message}`;
}

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_TOO_LONG_MESSAGE = '搜索关键词不能超过 128 字';

/** Contract pre-check: raw OR trimmed q over 128 Unicode code points blocks the request locally. */
function searchTooLong(raw: string): boolean {
  const trimmed = raw.trim();
  return [...raw].length > 128 || [...trimmed].length > 128;
}

function newKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `ct-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function contactDraftOf(contact: Contact): ContactForm {
  return {
    name: contact.name,
    title: contact.title ?? '',
    phone: contact.phone ?? '',
    email: contact.email ?? '',
    wechat: contact.wechat ?? '',
    isPrimary: contact.isPrimary === true,
    note: contact.note ?? '',
  };
}

function validateContactForm(form: ContactForm): string | null {
  const name = form.name.trim();
  if (!name || [...name].length > 128) return '联系人姓名需为 1–128 字';
  const limits: Array<[keyof ContactForm, number]> = [['title', 128], ['phone', 64], ['email', 256], ['wechat', 128], ['note', 1024]];
  for (const [key, limit] of limits) {
    const value = form[key];
    if (typeof value === 'string' && [...value].length > limit) return '联系人字段超出长度限制';
  }
  return null;
}

function createBody(form: ContactForm): ContactWriteInput {
  const body: ContactWriteInput = { name: form.name.trim(), isPrimary: form.isPrimary };
  if (form.title.trim()) body.title = form.title.trim();
  if (form.phone.trim()) body.phone = form.phone.trim();
  if (form.email.trim()) body.email = form.email.trim();
  if (form.wechat.trim()) body.wechat = form.wechat.trim();
  if (form.note.trim()) body.note = form.note.trim();
  return body;
}

function updateBody(form: ContactForm): ContactWriteInput {
  return {
    name: form.name.trim(),
    title: form.title.trim() ? form.title.trim() : null,
    phone: form.phone.trim() ? form.phone.trim() : null,
    email: form.email.trim() ? form.email.trim() : null,
    wechat: form.wechat.trim() ? form.wechat.trim() : null,
    isPrimary: form.isPrimary,
    note: form.note.trim() ? form.note.trim() : null,
  };
}

function mergeAccountCurrent(account: AccountObject | null, current: Record<string, unknown>): AccountObject | null {
  if (!account) return account;
  return {
    ...account,
    id: typeof current.id === 'string' && current.id ? current.id : account.id,
    name: typeof current.name === 'string' && current.name ? current.name : account.name,
    creditCode: current.creditCode === null || typeof current.creditCode === 'string' ? current.creditCode as string | null : account.creditCode,
    revision: typeof current.revision === 'number' && Number.isSafeInteger(current.revision) ? current.revision : account.revision,
    updatedAt: typeof current.updatedAt === 'string' && current.updatedAt ? current.updatedAt : account.updatedAt,
  };
}

function mergeContactCurrent(contacts: Contact[], current: Record<string, unknown>): Contact[] {
  const id = typeof current.id === 'string' ? current.id : '';
  if (!id) return contacts;
  return contacts.map((contact) => contact.id !== id ? contact : ({
    ...contact,
    id,
    accountId: typeof current.accountId === 'string' && current.accountId ? current.accountId : contact.accountId,
    name: typeof current.name === 'string' && current.name ? current.name : contact.name,
    revision: typeof current.revision === 'number' && Number.isSafeInteger(current.revision) ? current.revision : contact.revision,
    updatedAt: typeof current.updatedAt === 'string' && current.updatedAt ? current.updatedAt : contact.updatedAt,
  }));
}

export interface RadarAccountsProps {
  client: TenderRadarClient;
  selectedAccountId: string | null;
  forbidden?: boolean;
  offline?: boolean;
  onSelectAccount(accountId: string | null): void;
  onOpenOpportunity(opportunityId: string): void;
  onForbidden(code?: string): void;
  onNotice?(text: string): void;
}

export function RadarAccounts({
  client, selectedAccountId, forbidden = false, offline = false,
  onSelectAccount, onOpenOpportunity, onForbidden, onNotice,
}: RadarAccountsProps) {
  /* ------------------------------ list view ------------------------------ */
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [items, setItems] = useState<AccountListItem[]>([]);
  const [page, setPage] = useState<{ hasMore: boolean; cursor?: string }>({ hasMore: false });
  const [loading, setLoading] = useState(true);
  const [loadedOk, setLoadedOk] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<ErrorInfo | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const listEpochRef = useRef(0);
  const listLoadingMoreRef = useRef(false);
  const listLoadedOkRef = useRef(false);
  const lastQueryKeyRef = useRef<string | null>(null);
  const onForbiddenRef = useRef(onForbidden);
  onForbiddenRef.current = onForbidden;

  // Debounce only the q input: typing keeps current rows visible and sends one trailing trimmed query.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const appliedQuery = debouncedQuery.trim();
  const queryInvalid = searchTooLong(debouncedQuery);

  const buildListQuery = useCallback((cursor?: string): { q?: string; limit: number; cursor?: string } => ({
    limit: 20,
    ...(appliedQuery ? { q: appliedQuery } : {}),
    ...(cursor ? { cursor } : {}),
  }), [appliedQuery]);
  const queryKey = JSON.stringify({ q: appliedQuery, invalid: queryInvalid });

  useEffect(() => {
    if (selectedAccountId !== null) return;
    const epoch = ++listEpochRef.current;
    const queryChanged = lastQueryKeyRef.current !== queryKey;
    lastQueryKeyRef.current = queryKey;
    const hadData = listLoadedOkRef.current;
    listLoadingMoreRef.current = false;
    setLoadingMore(false);
    if (queryChanged) {
      // Debounced q change: reset cursor but keep visible rows until the new result arrives.
      setPage({ hasMore: false });
    }
    if (queryInvalid) {
      setLoading(false);
      setListError({ code: 'VALIDATION_ERROR', message: SEARCH_TOO_LONG_MESSAGE });
      return () => { listEpochRef.current += 1; };
    }
    setLoading(true);
    setListError(null);
    void (async () => {
      try {
        const result = await client.listAccounts(buildListQuery());
        if (epoch !== listEpochRef.current) return;
        setItems(result.items);
        setLoadedOk(true);
        listLoadedOkRef.current = true;
        setPage(result.page.hasMore === true && result.page.cursor ? { hasMore: true, cursor: result.page.cursor } : { hasMore: false });
      } catch (reason) {
        if (epoch !== listEpochRef.current) return;
        const code = forbiddenReadCodeOf(reason);
        if (code) { onForbiddenRef.current(code); setItems([]); setLoadedOk(false); listLoadedOkRef.current = false; return; }
        if (!hadData) {
          setItems([]);
          setLoadedOk(false);
          listLoadedOkRef.current = false;
        }
        setListError({
          ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
          message: describeError(reason),
        });
      } finally {
        if (epoch === listEpochRef.current) setLoading(false);
      }
    })();
    return () => { listEpochRef.current += 1; listLoadingMoreRef.current = false; };
  }, [selectedAccountId, queryKey, queryInvalid, refreshNonce, client]);

  const loadMoreAccounts = useCallback(async () => {
    if (listLoadingMoreRef.current || loading || !page.hasMore || !page.cursor) return;
    const cursor = page.cursor;
    const epoch = listEpochRef.current;
    listLoadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const result = await client.listAccounts(buildListQuery(cursor));
      if (epoch !== listEpochRef.current) return;
      setItems((current) => {
        const seen = new Set(current.map((item) => item.id));
        const appended = result.items.filter((item) => { if (seen.has(item.id)) return false; seen.add(item.id); return true; });
        return appended.length ? [...current, ...appended] : current;
      });
      const hadNew = result.items.some((item) => !items.some((existing) => existing.id === item.id));
      const nextCursor = result.page.hasMore === true && result.page.cursor && result.page.cursor !== cursor
        ? result.page.cursor : undefined;
      setPage(nextCursor && hadNew ? { hasMore: true, cursor: nextCursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== listEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      setListError({
        ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
        message: describeError(reason),
      });
    } finally {
      listLoadingMoreRef.current = false;
      if (epoch === listEpochRef.current) setLoadingMore(false);
    }
  }, [client, items, loading, page.cursor, page.hasMore, queryKey]);

  /* ----------------------------- detail view ----------------------------- */
  const [account, setAccount] = useState<AccountObject | null>(null);
  const [accountLoading, setAccountLoading] = useState(false);
  const [accountError, setAccountError] = useState<ErrorInfo | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [contactsPage, setContactsPage] = useState<{ hasMore: boolean; cursor?: string }>({ hasMore: false });
  const [contactsLoading, setContactsLoading] = useState(false);
  const [contactsLoadedOk, setContactsLoadedOk] = useState(false);
  const [contactsLoadingMore, setContactsLoadingMore] = useState(false);
  const [contactsError, setContactsError] = useState<ErrorInfo | null>(null);
  const [opps, setOpps] = useState<OpportunityListItem[]>([]);
  const [oppsPage, setOppsPage] = useState<{ hasMore: boolean; cursor?: string }>({ hasMore: false });
  const [oppsLoading, setOppsLoading] = useState(false);
  const [oppsLoadedOk, setOppsLoadedOk] = useState(false);
  const [oppsLoadingMore, setOppsLoadingMore] = useState(false);
  const [oppsError, setOppsError] = useState<ErrorInfo | null>(null);
  const detailEpochRef = useRef(0);
  const contactsEpochRef = useRef(0);
  const oppsEpochRef = useRef(0);
  const contactsLoadingMoreRef = useRef(false);
  const oppsLoadingMoreRef = useRef(false);
  const contactsLoadedOkRef = useRef(false);
  const oppsLoadedOkRef = useRef(false);
  const contactAttemptedRef = useRef(false);
  const latestAccountRevisionRef = useRef(0);
  const [contactModal, setContactModal] = useState<PendingContactWrite | null>(null);
  const [contactModalError, setContactModalError] = useState<string | null>(null);
  const [contactCard, setContactCard] = useState<ContactWriteCard | null>(null);
  const [failedContact, setFailedContact] = useState<PendingContactWrite | null>(null);
  const [contactBusy, setContactBusy] = useState(false);
  const [lastContactDraft, setLastContactDraft] = useState<ContactForm | null>(null);
  const contactGateRef = useRef(createWriteGate());
  const autoAccountRefreshRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const loadAccount = useCallback(async (accountId: string, opts: { auto?: boolean } = {}): Promise<boolean> => {
    const epoch = ++detailEpochRef.current;
    if (!opts.auto) { setAccountLoading(true); setAccountError(null); }
    try {
      const result = await client.getAccount(accountId);
      if (epoch !== detailEpochRef.current) return false;
      if (opts.auto && result.revision < latestAccountRevisionRef.current) return true;
      latestAccountRevisionRef.current = Math.max(latestAccountRevisionRef.current, result.revision);
      setAccount(result);
      setAccountError(null);
      return true;
    } catch (reason) {
      if (epoch !== detailEpochRef.current) return false;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return false; }
      if (!opts.auto) {
        setAccountError({
          ...(reason instanceof TenderRadarError ? { code: reason.code, ...(reason.status ? { status: reason.status } : {}) } : {}),
          message: describeError(reason),
        });
      }
      return false;
    } finally {
      if (epoch === detailEpochRef.current && !opts.auto) setAccountLoading(false);
    }
  }, [client]);

  const loadContacts = useCallback(async (accountId: string): Promise<void> => {
    const epoch = ++contactsEpochRef.current;
    const hadData = contactsLoadedOkRef.current;
    contactsLoadingMoreRef.current = false;
    setContactsLoading(true);
    setContactsLoadingMore(false);
    setContactsError(null);
    try {
      const result = await client.listAccountContacts(accountId, { limit: 50 });
      if (epoch !== contactsEpochRef.current) return;
      setContacts(result.items);
      setContactsLoadedOk(true);
      contactsLoadedOkRef.current = true;
      setContactsPage(result.page.hasMore === true && result.page.cursor ? { hasMore: true, cursor: result.page.cursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== contactsEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      if (!hadData) {
        setContacts([]);
        setContactsLoadedOk(false);
        contactsLoadedOkRef.current = false;
        setContactsPage({ hasMore: false });
      }
      setContactsError({
        ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
        message: describeError(reason),
      });
    } finally {
      if (epoch === contactsEpochRef.current) setContactsLoading(false);
    }
  }, [client]);

  const loadOpps = useCallback(async (accountId: string): Promise<void> => {
    const epoch = ++oppsEpochRef.current;
    const hadData = oppsLoadedOkRef.current;
    oppsLoadingMoreRef.current = false;
    setOppsLoading(true);
    setOppsLoadingMore(false);
    setOppsError(null);
    const query: OpportunityListQuery = { accountId, scope: 'all', limit: 20 };
    try {
      const result = await client.listOpportunities(query);
      if (epoch !== oppsEpochRef.current) return;
      setOpps(result.items);
      setOppsLoadedOk(true);
      oppsLoadedOkRef.current = true;
      setOppsPage(result.page.hasMore === true && result.page.cursor ? { hasMore: true, cursor: result.page.cursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== oppsEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      if (!hadData) {
        setOpps([]);
        setOppsLoadedOk(false);
        oppsLoadedOkRef.current = false;
        setOppsPage({ hasMore: false });
      }
      setOppsError({
        ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
        message: describeError(reason),
      });
    } finally {
      if (epoch === oppsEpochRef.current) setOppsLoading(false);
    }
  }, [client]);

  const refreshAccountDetail = useCallback(async () => {
    if (!selectedAccountId) return;
    void loadContacts(selectedAccountId);
    void loadOpps(selectedAccountId);
    await loadAccount(selectedAccountId);
  }, [loadAccount, loadContacts, loadOpps, selectedAccountId]);

  useEffect(() => {
    if (!selectedAccountId) {
      setAccount(null);
      setContacts([]);
      setOpps([]);
      setAccountError(null);
      setAccountLoading(false);
      setContactsError(null);
      setOppsError(null);
      setContactCard(null);
      setFailedContact(null);
      setContactModal(null);
      setContactModalError(null);
      return;
    }
    detailEpochRef.current += 1;
    contactsEpochRef.current += 1;
    oppsEpochRef.current += 1;
    setAccount(null);
    setContacts([]);
    setOpps([]);
    setContactCard(null);
    setFailedContact(null);
    setContactModal(null);
    setContactModalError(null);
    setAccountError(null);
    setContactsError(null);
    setOppsError(null);
    setAccountLoading(false);
    setContactsLoading(false);
    setOppsLoading(false);
    setContactsLoadedOk(false);
    setOppsLoadedOk(false);
    contactsLoadedOkRef.current = false;
    oppsLoadedOkRef.current = false;
    latestAccountRevisionRef.current = 0;
    autoAccountRefreshRef.current = false;
    void (async () => {
      const ok = await loadAccount(selectedAccountId);
      if (!ok) return;
      void loadContacts(selectedAccountId);
      void loadOpps(selectedAccountId);
    })();
  }, [selectedAccountId, client, loadAccount, loadContacts, loadOpps]);

  const loadMoreContacts = async () => {
    if (!selectedAccountId || contactsLoadingMoreRef.current || contactsLoading || !contactsPage.hasMore || !contactsPage.cursor) return;
    const cursor = contactsPage.cursor;
    const epoch = contactsEpochRef.current;
    contactsLoadingMoreRef.current = true;
    setContactsLoadingMore(true);
    try {
      const result = await client.listAccountContacts(selectedAccountId, { limit: 50, cursor });
      if (epoch !== contactsEpochRef.current) return;
      setContacts((current) => {
        const seen = new Set(current.map((item) => item.id));
        const appended = result.items.filter((item) => { if (seen.has(item.id)) return false; seen.add(item.id); return true; });
        return appended.length ? [...current, ...appended] : current;
      });
      const hadNew = result.items.some((item) => !contacts.some((existing) => existing.id === item.id));
      const nextCursor = result.page.hasMore === true && result.page.cursor && result.page.cursor !== cursor ? result.page.cursor : undefined;
      setContactsPage(nextCursor && hadNew ? { hasMore: true, cursor: nextCursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== contactsEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      setContactsError({ message: describeError(reason) });
    } finally {
      contactsLoadingMoreRef.current = false;
      if (epoch === contactsEpochRef.current) setContactsLoadingMore(false);
    }
  };

  const loadMoreOpps = async () => {
    if (!selectedAccountId || oppsLoadingMoreRef.current || oppsLoading || !oppsPage.hasMore || !oppsPage.cursor) return;
    const cursor = oppsPage.cursor;
    const epoch = oppsEpochRef.current;
    oppsLoadingMoreRef.current = true;
    setOppsLoadingMore(true);
    try {
      const query: OpportunityListQuery = { accountId: selectedAccountId, scope: 'all', limit: 20, cursor };
      const result = await client.listOpportunities(query);
      if (epoch !== oppsEpochRef.current) return;
      setOpps((current) => {
        const seen = new Set(current.map((item) => item.opportunityId));
        const appended = result.items.filter((item) => { if (seen.has(item.opportunityId)) return false; seen.add(item.opportunityId); return true; });
        return appended.length ? [...current, ...appended] : current;
      });
      const hadNew = result.items.some((item) => !opps.some((existing) => existing.opportunityId === item.opportunityId));
      const nextCursor = result.page.hasMore === true && result.page.cursor && result.page.cursor !== cursor ? result.page.cursor : undefined;
      setOppsPage(nextCursor && hadNew ? { hasMore: true, cursor: nextCursor } : { hasMore: false });
    } catch (reason) {
      if (epoch !== oppsEpochRef.current) return;
      const code = forbiddenReadCodeOf(reason);
      if (code) { onForbiddenRef.current(code); return; }
      setOppsError({
        ...(reason instanceof TenderRadarError ? { code: reason.code } : {}),
        message: describeError(reason),
      });
    } finally {
      oppsLoadingMoreRef.current = false;
      if (epoch === oppsEpochRef.current) setOppsLoadingMore(false);
    }
  };

  const openCreateContact = () => {
    if (!account) return;
    const preserved = failedContact?.mode === 'create' ? failedContact.form : lastContactDraft;
    setContactModalError(null);
    contactAttemptedRef.current = false;
    setContactModal({
      mode: 'create',
      form: preserved ? { ...preserved } : { ...EMPTY_FORM },
      expectedRevision: account.revision,
      expectedAccountRevision: account.revision,
      idempotencyKey: newKey(),
    });
  };

  const openEditContact = (contact: Contact) => {
    if (!account) return;
    const preserved = failedContact?.mode === 'update' && failedContact.contactId === contact.id
      ? failedContact.form : contactDraftOf(contact);
    setContactModalError(null);
    contactAttemptedRef.current = false;
    setContactModal({
      mode: 'update',
      contactId: contact.id,
      form: { ...preserved },
      expectedRevision: contact.revision,
      expectedAccountRevision: account.revision,
      idempotencyKey: newKey(),
    });
  };

  const executeContactWrite = async (pending: PendingContactWrite): Promise<void> => {
    if (!selectedAccountId) return;
    const body = pending.mode === 'create' ? createBody(pending.form) : updateBody(pending.form);
    const options = { ifMatch: formatIfMatch(pending.expectedRevision), idempotencyKey: pending.idempotencyKey };
    try {
      const result = pending.mode === 'create'
        ? await client.createAccountContact(selectedAccountId, body, options)
        : await client.updateContact(pending.contactId!, body, options);
      if (!mountedRef.current) return;
      setContacts((current) => applyContactWriteLocal(current, result));
      setContactModal(null);
      setContactModalError(null);
      setContactCard(null);
      setFailedContact(null);
      setLastContactDraft(null);
      contactAttemptedRef.current = false;
      onNotice?.('联系人已保存');
    } catch (reason) {
      if (!mountedRef.current) return;
      const err = reason instanceof TenderRadarError ? reason : undefined;
      const code = err?.code ?? 'INTERNAL_ERROR';
      const message = describeError(reason);
      const accountCurrent = err?.accountCurrent as Record<string, unknown> | undefined;
      const contactCurrent = err?.contactCurrent as Record<string, unknown> | undefined;
      if (accountCurrent) {
        const currentRevision = typeof accountCurrent.revision === 'number' && Number.isSafeInteger(accountCurrent.revision) ? accountCurrent.revision : 0;
        latestAccountRevisionRef.current = Math.max(latestAccountRevisionRef.current, currentRevision);
        setAccount((current) => mergeAccountCurrent(current, accountCurrent));
      }
      if (contactCurrent) setContacts((current) => mergeContactCurrent(current, contactCurrent));
      const retryable = code === 'TRANSPORT_ERROR' || code === 'TIMEOUT' || code === 'SERVICE_UNAVAILABLE' || code === 'INTERNAL_ERROR' || !err;
      const revisionOf = (value: Record<string, unknown> | undefined): number | undefined => (
        typeof value?.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : undefined
      );
      const keepForm = (): void => {
        setContactModal(pending);
        if (pending.mode === 'create') setLastContactDraft(pending.form);
      };
      if (code === 'REVISION_CONFLICT' || code === 'PRECONDITION_REQUIRED') {
        const summary = accountCurrent
          ? `最新版本 r${String(accountCurrent.revision ?? '')} · 客户 ${String(accountCurrent.name ?? '')}`
          : contactCurrent
            ? `最新版本 r${String(contactCurrent.revision ?? '')} · 联系人 ${String(contactCurrent.name ?? '')}`
            : undefined;
        const nextRevision = pending.mode === 'create' ? revisionOf(accountCurrent) : revisionOf(contactCurrent);
        const nextPending: PendingContactWrite = {
          ...pending,
          ...(nextRevision !== undefined ? { expectedRevision: nextRevision } : {}),
          ...(pending.mode === 'create' && nextRevision !== undefined ? { expectedAccountRevision: nextRevision } : {}),
          idempotencyKey: newKey(),
        };
        setContactModal(nextPending);
        setFailedContact(nextPending);
        if (pending.mode === 'create') setLastContactDraft(pending.form);
        setContactCard({
          code, title: '联系人保存失败',
          ...(summary ? { detail: summary } : {}),
          body: '请求没有提交，表单已保留；请确认最新版本后重试。',
          retryable: true,
        });
        if (accountCurrent && !autoAccountRefreshRef.current) {
          autoAccountRefreshRef.current = true;
          const accountId = selectedAccountId;
          void loadAccount(accountId, { auto: true });
        }
      } else if (code === 'FORBIDDEN' || code === 'ACCESS_DISABLED') {
        keepForm();
        setFailedContact(null);
        setContactCard({
          code, title: '联系人保存失败',
          body: message && message !== 'FORBIDDEN' ? message : '当前账号没有操作团队商机的权限，请联系管理员或切换账号。',
        });
      } else if (code === 'ACCOUNT_CONFLICT') {
        keepForm();
        setFailedContact(null);
        const readable = /contact/i.test(message) ? '该客户仍有关联联系人' : '客户名称/信用代码/别名已被占用';
        setContactCard({ code, title: '客户保存失败', body: readable });
      } else if (code === 'VALIDATION_ERROR') {
        keepForm();
        setFailedContact(null);
        setContactCard({ code, title: '联系人保存失败', body: withPrefix('联系人保存失败：', message) });
      } else if (retryable) {
        keepForm();
        setFailedContact(pending);
        setContactCard({ code, title: '联系人保存失败', body: withPrefix('联系人保存失败：', message), retryable: true });
      } else {
        keepForm();
        setFailedContact(null);
        setContactCard({ code, title: '联系人保存失败', body: withPrefix('联系人保存失败：', message) });
      }
    }
  };

  const contactGateKey = (pending: PendingContactWrite) => `contact:${selectedAccountId ?? ''}:${pending.mode}:${pending.contactId ?? ''}`;

  const confirmContact = () => {
    const pending = contactModal;
    if (!pending) return;
    if (offline) { setContactModalError('当前离线，联网后才能提交'); setContactCard({ code: 'OFFLINE', title: '当前离线，联网后才能提交', body: '当前离线，联网后才能提交' }); return; }
    const invalid = validateContactForm(pending.form);
    if (invalid) { setContactModalError(invalid); return; }
    const key = contactGateKey(pending);
    if (!contactGateRef.current.tryAcquire(key)) return;
    contactAttemptedRef.current = true;
    setContactCard(null);
    setContactModalError(null);
    setContactBusy(true);
    void executeContactWrite(pending).finally(() => {
      contactGateRef.current.release(key);
      if (mountedRef.current) setContactBusy(false);
    });
  };

  const retryContact = () => {
    const pending = failedContact;
    if (!pending) return;
    if (offline) {
      setContactCard({ code: 'OFFLINE', title: '当前离线，联网后才能提交', body: '当前离线，联网后才能提交' });
      return;
    }
    const key = contactGateKey(pending);
    if (!contactGateRef.current.tryAcquire(key)) return;
    contactAttemptedRef.current = true;
    setContactCard(null);
    setContactBusy(true);
    void executeContactWrite(pending).finally(() => {
      contactGateRef.current.release(key);
      if (mountedRef.current) setContactBusy(false);
    });
  };

  const patchContactForm = (updater: (form: ContactForm) => ContactForm): void => {
    setContactModal((current) => {
      if (!current) return current;
      const changed = contactAttemptedRef.current;
      return {
        ...current,
        form: updater(current.form),
        ...(changed ? { idempotencyKey: newKey() } : {}),
      };
    });
    if (contactAttemptedRef.current) {
      contactAttemptedRef.current = false;
      setContactCard(null);
      setFailedContact(null);
    }
    setContactModalError(null);
  };

  /* ------------------------------ render ------------------------------ */
  if (selectedAccountId !== null) {
    if (accountLoading && !account) {
      return <div className="crm-accounts" data-testid="crm-accounts">
        <button type="button" className="back-btn" onClick={() => onSelectAccount(null)}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
        <StatusSlot testId="account-loading" tone="info" text="正在加载客户…" />
      </div>;
    }
    if (!account) {
      const notFound = accountError?.code === 'NOT_FOUND' || accountError?.status === 404;
      const offlineEmpty = accountError && networkCode(accountError.code);
      return <div className="crm-accounts" data-testid="crm-accounts">
        <button type="button" className="back-btn" onClick={() => onSelectAccount(null)}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
        {notFound
          ? <DecisionCard tone="error" testId="account-not-found" title="这个客户不存在或已下线" actions={<>
            <button type="button" className="btn small" onClick={() => onSelectAccount(null)}>返回列表</button>
            <button type="button" className="btn small ghost" onClick={() => onSelectAccount(null)}>关闭</button>
          </>} />
          : offlineEmpty
            ? <DecisionCard tone="error" testId="account-offline" title="当前离线，暂时无法读取平台数据" actions={<><button type="button" className="btn small" onClick={() => void refreshAccountDetail()}>重试</button><button type="button" className="btn small ghost" onClick={() => onSelectAccount(null)}>关闭</button></>} />
            : <DecisionCard tone="error" testId="account-error-card" title="客户读取失败" detail={withPrefix('客户读取失败：', accountError?.message ?? '')}
              actions={<>
                <button type="button" className="btn small" onClick={() => void refreshAccountDetail()}>重试</button>
                <button type="button" className="btn small ghost" onClick={() => onSelectAccount(null)}>关闭</button>
              </>} />}
      </div>;
    }
    const creditMissing = creditCodeMissingMarker(account.creditCodeMissing);
    return <div className="crm-accounts" data-testid="crm-accounts">
      <button type="button" className="back-btn" onClick={() => onSelectAccount(null)}><Icon name="arrow" style={{ transform: 'rotate(180deg)' }} />返回列表</button>
      {accountError ? <DecisionCard tone="error" testId="account-error-card" title="客户读取失败" detail={withPrefix('客户读取失败：', accountError.message)}
        actions={<>
          <button type="button" className="btn small" onClick={() => void refreshAccountDetail()}>重试</button>
          <button type="button" className="btn small ghost" onClick={() => setAccountError(null)}>关闭</button>
        </>} /> : null}
      {contactCard && !contactModal ? <div role="alert" className="radar-conflict-slot">
        <DecisionCard
          tone="error"
          testId="radar-conflict-card"
          title={contactCard.title}
          detail={[contactCard.detail, contactCard.body].filter(Boolean).join(' · ') || undefined}
          actions={<>
            {contactCard.retryable ? <button type="button" className="btn small primary" data-testid="contact-write-retry" disabled={offline} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={retryContact}>重试</button> : null}
            <button type="button" className="btn small" data-testid="conflict-close" onClick={() => { setContactCard(null); setFailedContact(null); }}>关闭</button>
          </>}
        />
      </div> : null}
      <section className="account-detail-card" data-testid="account-detail">
        <div className="section-head">
          <div>
            <h1>{account.name}</h1>
            {account.creditCode !== null ? <p data-testid="account-credit-code">统一社会信用代码：{account.creditCode}</p> : null}
            {creditMissing ? <span className="badge outline" data-testid="account-credit-missing">{creditMissing}</span> : null}
            <p className="muted">创建于 {formatWhen(account.createdAt) || account.createdAt} · 更新于 {formatWhen(account.updatedAt) || account.updatedAt}</p>
          </div>
          <div className="heading-actions">
            <button type="button" className="btn" aria-label="刷新" onClick={() => void refreshAccountDetail()} disabled={accountLoading}>刷新</button>
          </div>
        </div>
        <div className="account-aliases" data-testid="account-aliases">
          <h3>别名</h3>
          {account.aliases.length === 0 ? <p className="muted">暂无别名</p> : <ul>
            {account.aliases.map((alias) => <li key={alias.id} data-testid={`account-alias-${alias.id}`}>{alias.alias}</li>)}
          </ul>}
        </div>
        <p className="muted" data-testid="account-original-buyer-note">{ACCOUNT_ORIGINAL_BUYER_NOTE}</p>
      </section>

      <section className="account-contacts" data-testid="account-contacts">
        <h3>联系人</h3>
        {contactsError ? <DecisionCard tone="error" testId="account-contacts-error" title="联系人读取失败" detail={withPrefix('联系人读取失败：', contactsError.message)}
          actions={<>
            <button type="button" className="btn small" onClick={() => { if (selectedAccountId) void loadContacts(selectedAccountId); }}>重试</button>
            <button type="button" className="btn small ghost" onClick={() => setContactsError(null)}>关闭</button>
          </>} /> : null}
        {contactsLoading ? <StatusSlot testId="account-contacts-loading" tone="info" text="正在加载联系人…" /> : null}
        {contactsLoadedOk && !contactsLoading && !contactsError && contacts.length === 0 ? <div className="empty-state" data-testid="account-contacts-empty">
          <p>还没有联系人</p>
          <button type="button" className="btn small primary" data-testid="contact-add" disabled={offline} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={openCreateContact}>添加联系人</button>
        </div> : null}
        {contacts.length > 0 ? <div className="contact-rows">
          {contacts.map((contact) => (
            <div key={contact.id} className="contact-row" data-testid={`account-contact-${contact.id}`}>
              <b>{contact.name}</b>
              {contact.isPrimary ? <span className="badge outline">主要联系人</span> : null}
              {contact.title ? <span>{contact.title}</span> : null}
              {contact.phone ? <span>{contact.phone}</span> : null}
              {contact.email ? <span>{contact.email}</span> : null}
              {contact.wechat ? <span>{contact.wechat}</span> : null}
              {contact.note ? <span>{contact.note}</span> : null}
              <button type="button" className="btn small" aria-label={`编辑联系人 ${contact.name}`} data-testid={`contact-edit-${contact.id}`} disabled={offline} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={() => openEditContact(contact)}>编辑</button>
            </div>
          ))}
          <div className="inline-actions">
            <button type="button" className="btn small" data-testid="contact-add-more" disabled={offline} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={openCreateContact}>添加联系人</button>
            {contactsPage.hasMore && contactsPage.cursor ? <button type="button" className="btn small" disabled={contactsLoadingMore} onClick={() => void loadMoreContacts()}>{contactsLoadingMore ? '加载中…' : '加载更多'}</button> : null}
          </div>
        </div> : null}
      </section>

      <section className="account-opportunities" data-testid="account-opportunities">
        <h3>关联机会</h3>
        {oppsLoading ? <StatusSlot testId="account-opps-loading" tone="info" text="正在加载关联机会…" /> : null}
        {oppsError ? <DecisionCard tone="error" testId="account-opps-error" title="机会读取失败" detail={withPrefix('机会读取失败：', oppsError.message)}
          actions={<>
            <button type="button" className="btn small" onClick={() => { if (selectedAccountId) void loadOpps(selectedAccountId); }}>重试</button>
            <button type="button" className="btn small ghost" onClick={() => setOppsError(null)}>关闭</button>
          </>} /> : null}
        {oppsLoadedOk && !oppsLoading && !oppsError && opps.length === 0 ? <p data-testid="account-opps-empty">这个客户还没有关联机会</p> : null}
        {opps.length > 0 ? <div className="opp-rows">
          {opps.map((item) => {
            const mirror = item.stage ? undefined : stageFromStatusMirror(item.status);
            const stage = item.stage ?? mirror?.stage ?? 'lead';
            const paused = item.stage ? item.paused === true : mirror?.paused === true;
            return <button
              key={item.opportunityId}
              type="button"
              className="opp-row"
              data-testid={`account-opp-${item.opportunityId}`}
              onClick={() => onOpenOpportunity(item.opportunityId)}
            >
              <b>{opportunityTitle(item.title)}</b>
              <span className="status-pill">{stageLabel(stage)}</span>
              {stage === 'following' && paused ? <span className="badge outline">已暂停</span> : null}
              {item.archiveState === 'archived' ? <span className="badge outline">已归档</span> : null}
              <span className="muted">{opportunityClientCol(item.accountId, item.accountName)}</span>
              <span className="muted">{opportunityUpdatedAt(item.updatedAt)}</span>
            </button>;
          })}
          {oppsPage.hasMore && oppsPage.cursor ? <button type="button" className="btn small" disabled={oppsLoadingMore} onClick={() => void loadMoreOpps()}>{oppsLoadingMore ? '加载中…' : '加载更多'}</button> : null}
        </div> : null}
      </section>

      {contactModal ? <ConfirmModal
        title={contactModal.mode === 'create' ? '添加联系人' : '编辑联系人'}
        confirmLabel="保存"
        busy={contactBusy || offline}
        onClose={() => { setContactModal(null); setContactModalError(null); setContactCard(null); setFailedContact(null); contactAttemptedRef.current = false; }}
        onConfirm={confirmContact}
      >
        {contactCard ? <DecisionCard
          tone="error" testId="radar-conflict-card" title={contactCard.title}
          detail={[contactCard.detail, contactCard.body].filter(Boolean).join(' · ') || undefined}
          actions={<>
            {contactCard.retryable ? <button type="button" className="btn small primary" data-testid="contact-write-retry" disabled={offline} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={retryContact}>重试</button> : null}
            <button type="button" className="btn small" data-testid="conflict-close" onClick={() => { setContactCard(null); setFailedContact(null); }}>关闭</button>
          </>}
        /> : null}
        <p className="crm-field-hint">姓名必填（trim 后 1–128 字）；职位≤128、电话≤64、邮箱≤256、微信≤128、备注≤1024 字。失败时不会清空已填内容。</p>
        <div className="form-grid contact-form">
          <div className="field full"><label htmlFor="contact-name">姓名</label><input id="contact-name" value={contactModal.form.name} onChange={(event) => patchContactForm((form) => ({ ...form, name: event.target.value }))} /></div>
          <div className="field"><label htmlFor="contact-title">职位</label><input id="contact-title" value={contactModal.form.title} onChange={(event) => patchContactForm((form) => ({ ...form, title: event.target.value }))} /></div>
          <div className="field"><label htmlFor="contact-phone">电话</label><input id="contact-phone" value={contactModal.form.phone} onChange={(event) => patchContactForm((form) => ({ ...form, phone: event.target.value }))} /></div>
          <div className="field"><label htmlFor="contact-email">邮箱</label><input id="contact-email" value={contactModal.form.email} onChange={(event) => patchContactForm((form) => ({ ...form, email: event.target.value }))} /></div>
          <div className="field"><label htmlFor="contact-wechat">微信</label><input id="contact-wechat" value={contactModal.form.wechat} onChange={(event) => patchContactForm((form) => ({ ...form, wechat: event.target.value }))} /></div>
          <div className="field full"><label htmlFor="contact-note">备注</label><textarea id="contact-note" rows={2} value={contactModal.form.note} onChange={(event) => patchContactForm((form) => ({ ...form, note: event.target.value }))} /></div>
          <div className="field full"><label className="check-label"><input type="checkbox" checked={contactModal.form.isPrimary} onChange={(event) => patchContactForm((form) => ({ ...form, isPrimary: event.target.checked }))} />主要联系人</label></div>
        </div>
        {contactModalError ? <DecisionCard tone="error" testId="contact-form-error" title={contactModalError} actions={<button type="button" className="btn small ghost" onClick={() => setContactModalError(null)}>关闭</button>} /> : null}
      </ConfirmModal> : null}
    </div>;
  }

  const searchActive = query.trim() !== '';
  const showOfflineEmpty = Boolean(items.length === 0 && ((listError && networkCode(listError.code)) || (!listError && loadedOk === false && loading === false && offline)));
  const filtered = items.length === 0;
  return <div className="crm-accounts" data-testid="crm-accounts">
    <div className="radar-heading"><div><h1>客户</h1></div><div className="heading-actions">
      <button type="button" className="btn" aria-label="刷新" onClick={() => setRefreshNonce((value) => value + 1)} disabled={loading}><Icon name="refresh" />{loading ? '加载中…' : '刷新'}</button>
    </div></div>
    {forbidden ? <DecisionCard tone="error" testId="crm-forbidden-card" title="当前账号无权查看团队商机" detail="你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。" actions={<button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重新检查</button>} /> : null}
    <section className="list-card card">
      <div className="list-toolbar">
        <label className="search"><Icon name="search" size={14} /><input aria-label="搜索客户" placeholder="搜索客户名称/信用代码/别名" value={query} onChange={(event) => setQuery(event.target.value)} />{query ? <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><Icon name="close" size={12} /></button> : null}</label>
      </div>
      {listError && !forbidden ? <div role="alert">
        {showOfflineEmpty ? <DecisionCard tone="error" testId="accounts-offline" title="当前离线，暂时无法读取平台数据" actions={<button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button>} />
          : <DecisionCard
            tone="error"
            testId="accounts-error-card"
            title={listError.code === 'VALIDATION_ERROR' ? '客户查询参数无效' : '客户读取失败'}
            detail={listError.code === 'VALIDATION_ERROR' ? listError.message : withPrefix('客户读取失败：', listError.message)}
            actions={<>
              {listError.code !== 'VALIDATION_ERROR' ? <button type="button" className="btn small" onClick={() => setRefreshNonce((value) => value + 1)}>重试</button> : null}
              <button type="button" className="btn small ghost" data-testid="accounts-error-close" onClick={() => setListError(null)}>关闭</button>
            </>}
          />}
      </div> : null}
      {loading ? <StatusSlot testId="accounts-loading" tone="info" text="正在加载客户…" /> : null}
      {loadedOk && !loading && !forbidden && !listError && filtered ? <div className="empty-state" data-testid="accounts-empty">
        {searchActive ? <>
          <h3>没有匹配的客户</h3>
          <button type="button" className="btn" onClick={() => setQuery('')}>清除搜索</button>
        </> : <>
          <h3>还没有客户</h3>
          <p className="empty-hint">{ACCOUNT_EMPTY_HINT}</p>
          <button type="button" className="btn" onClick={() => setRefreshNonce((value) => value + 1)}>刷新</button>
        </>}
      </div> : null}
      {items.length > 0 && !forbidden ? <div className="table-scroll">
        <table className="tender-table crm-table">
          <thead><tr><th>客户名称</th><th>统一社会信用代码</th><th>别名数</th><th>关联机会数</th><th>更新时间</th></tr></thead>
          <tbody>
            {items.map((item) => {
              const cols = accountListCols(item);
              return <tr
                key={item.id}
                data-testid={`account-row-${item.id}`}
                tabIndex={0}
                onClick={() => onSelectAccount(item.id)}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectAccount(item.id); } }}
              >
                <td>
                  <div className="opportunity-title">{cols.name}</div>
                  {cols.creditCodeMissing ? <span className="badge outline" data-testid={`account-credit-missing-${item.id}`}>统一社会信用代码缺失</span> : null}
                </td>
                <td>{cols.creditCode !== null ? cols.creditCode : ''}</td>
                <td>别名数：{cols.aliasCount}</td>
                <td>关联机会数：{cols.opportunityCount}</td>
                <td>{opportunityUpdatedAt(cols.updatedAt)}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div> : null}
      {!forbidden && items.length > 0 ? <div className="list-foot">
        <span className="muted">已加载 {items.length} 条</span>
        {page.hasMore && page.cursor ? <button type="button" className="btn small" disabled={loadingMore} onClick={() => void loadMoreAccounts()}>{loadingMore ? '加载中…' : '加载更多'}</button> : null}
      </div> : null}
    </section>
  </div>;
}
