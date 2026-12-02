/**
 * The test suite never reaches Firestore.
 *
 * There is no emulator and no credentials in CI, so the store is replaced with
 * the in-memory implementation before any test file loads. The behaviour under
 * test is the behaviour the Firestore store implements.
 */
import { MemoryStore } from "../server/memory-store";
import { setStore } from "../server/store";

setStore(new MemoryStore());
