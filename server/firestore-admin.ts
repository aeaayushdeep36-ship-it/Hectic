/**
 * The Admin SDK bootstrap.
 *
 * The app is initialised exactly once per process and reused afterwards, so a
 * hot-reload or a second request never opens a second connection pool.
 */
import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { readAdminCredentials } from "./firestore-config";

export class FirestoreNotConfiguredError extends Error {
  constructor() {
    super(
      "Firestore is not configured. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY.",
    );
    this.name = "FirestoreNotConfiguredError";
  }
}

const globalForAdmin = globalThis as unknown as { hecticAdminApp?: App };

function adminApp(): App {
  if (globalForAdmin.hecticAdminApp) return globalForAdmin.hecticAdminApp;

  const credentials = readAdminCredentials();
  if (!credentials) throw new FirestoreNotConfiguredError();

  const existing = getApps()[0];
  const app =
    existing ??
    initializeApp({
      credential: cert({
        projectId: credentials.projectId,
        clientEmail: credentials.clientEmail,
        privateKey: credentials.privateKey,
      }),
    });
  globalForAdmin.hecticAdminApp = app;
  return app;
}

/** The server-side Firestore handle. Throws when the admin SDK is not set up. */
export function getAdminDb(): Firestore {
  return getFirestore(adminApp());
}
