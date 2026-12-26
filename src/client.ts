import { createApi } from './api';

export const base = import.meta.env.BASE_URL;
export const sandboxBuild = base === '/dev/';
export const api = createApi(base);
export type Api = typeof api;
