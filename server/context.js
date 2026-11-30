import { AsyncLocalStorage } from 'node:async_hooks';

// Which workspace (tenant) the current request, webhook event or background job belongs to.
// Every database helper in db.js reads it, so a query can only ever touch that workspace's data.
export const context = new AsyncLocalStorage();

export const currentWorkspaceId = () => context.getStore()?.wsId ?? null;
export const currentUser = () => context.getStore()?.user ?? null;

/** Run `fn` (and everything it awaits or schedules) inside one workspace. */
export const withWorkspace = (wsId, fn, extra = {}) => context.run({ wsId: Number(wsId), ...extra }, fn);
