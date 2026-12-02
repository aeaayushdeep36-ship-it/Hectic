/**
 * Firestore admin credentials, read from the environment.
 *
 * This module deliberately imports nothing: it is read by the store selector
 * on every server start, and it must not pull the Admin SDK into the bundle.
 */

export interface AdminCredentials {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: string;
}

/**
 * The private key usually arrives with escaped newlines ("-----BEGIN ...\n").
 * They have to be restored before the key is handed to the Admin SDK.
 */
export function normalisePrivateKey(raw: string): string {
  return raw.replace(/\\n/g, "\n").trim();
}

export function readAdminCredentials(): AdminCredentials | null {
  const projectId = (process.env.FIREBASE_PROJECT_ID ?? "").trim();
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL ?? "").trim();
  const privateKey = normalisePrivateKey(process.env.FIREBASE_PRIVATE_KEY ?? "");
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey };
}

/**
 * True when the deployment has the three admin variables. This is the switch
 * that decides between Firestore and the in-memory store.
 */
export function isFirestoreConfigured(): boolean {
  return readAdminCredentials() !== null;
}
