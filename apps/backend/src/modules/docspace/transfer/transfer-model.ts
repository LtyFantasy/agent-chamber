/** Private persisted metadata: bodies and binary bytes always remain in immutable files. */
import type { DocSpaceArchiveManifest } from '@agent-chamber/shared';
import type { StoredTransferFile } from './transfer-file-store';
import type { TransferDocContext } from '../doc.service';

/** A completed upload part is registered only after durable publication. */
export interface TransferPart extends StoredTransferFile {
  /** Sequential part number. */ index: number;
}
/** Bounded entry metadata saved beside the manifest, never exposed by status. */
export interface TransferPackage {
  /** Validated portable metadata. */ manifest: DocSpaceArchiveManifest;
  /** ZIP entry -> private immutable handle. */ files: Record<string, StoredTransferFile>;
  /** Legacy invalid union payloads remain per-item failures after confirmation. */
  invalidMedia?: Array<{ key: string; sourceKey: string }>;
  /** Legacy docs may request category resolution without supplying category curation. */
  implicitCategoryNames?: string[];
  /** Private legacy field masks; ZIP never uses optional curation semantics. */
  legacyPresence?: Record<string, NonNullable<TransferDocContext['legacyPresence']>>;
}
/** Frozen target path assumptions, rechecked at confirm and inside the actual Doc lock. */
export interface TransferDocumentTarget {
  /** Actual or freshly preallocated target UUID, never a source UUID. */ id: string;
  /** Null means this path must still be absent. */ expectedId: string | null;
  /** Source payload token of the current target, nullable for historical docs. */ expectedContentHash:
    | string
    | null;
  /** Full relevant target curation fingerprint. */ expectedCurationFingerprint: string | null;
}
