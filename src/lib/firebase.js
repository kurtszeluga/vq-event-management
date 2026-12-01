import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentSingleTabManager
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';

const firebaseCoreConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID
};

const firebaseConfig = {
  ...firebaseCoreConfig,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET
};

export const firebaseConfigured = Object.values(firebaseCoreConfig).every(Boolean);

export const app = firebaseConfigured ? initializeApp(firebaseConfig) : null;
export const auth = app ? getAuth(app) : null;

// Firestore keeps its documents in IndexedDB rather than only in memory.
//
// Without this the app shell is cached by the service worker but every screen
// behind it is empty the moment the network is: the shell loads, each list asks
// Firestore, and nothing answers. With it, what was read last time renders
// straight away - which is the difference between a usable and a useless app in
// a meeting hall with bad wifi. Reads still go to the server first when there
// is one, so this does not serve stale data to someone who is online.
//
// Single tab, not multiple, and this is the whole reason:
//
// persistentMultipleTabManager shipped here first, so that several admin tabs
// could share one cache. On 2026-12-01, within hours, Safari on macOS showed
// empty lists across the site - no error, no failed request, every query simply
// never answering - and quitting and relaunching Safari put it right. That is
// the signature of its coordination lease. The tabs share the cache by electing
// one owner in IndexedDB, and Safari freezes background tabs aggressively
// enough that the owner can stop answering without releasing anything; the
// remaining tabs then wait for a lease that is never coming back. Nothing
// surfaces, because from the app's side the query is merely slow.
//
// The single-tab manager has no lease to get stuck on. The cost is that a
// second tab of the same site gets no persistence and quietly runs on memory,
// which is a far better failure than a page that renders nothing. It also costs
// the installed app nothing at all: a standalone home screen app is one tab by
// definition, and the offline behaviour this was added for is entirely its.
//
// initializeFirestore has to run before anything calls getFirestore on this
// app, so this is the only place Firestore is started. Where IndexedDB is
// unavailable - Safari private browsing - the SDK falls back to the memory
// cache on its own, so there is nothing to catch here.
function startFirestore(firebaseApp) {
  return initializeFirestore(firebaseApp, {
    localCache: persistentLocalCache({
      tabManager: persistentSingleTabManager({})
    })
  });
}

export const db = app ? startFirestore(app) : null;
export const storage = app ? getStorage(app) : null;
