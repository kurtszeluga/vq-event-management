import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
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
// The multi-tab manager because the admin screens get opened in several tabs at
// once; the single-tab default gives persistence to whichever tab asked first
// and leaves the rest on memory.
//
// initializeFirestore has to run before anything calls getFirestore on this
// app, so this is the only place Firestore is started. Where IndexedDB is
// unavailable - Safari private browsing - the SDK falls back to the memory
// cache on its own, so there is nothing to catch here.
function startFirestore(firebaseApp) {
  return initializeFirestore(firebaseApp, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    })
  });
}

export const db = app ? startFirestore(app) : null;
export const storage = app ? getStorage(app) : null;
