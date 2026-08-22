// Shared crypto payload shapes.
// Lives in its own module so x3dh, dhratchet, messaging and the chat types can
// all reference it without forming an import cycle.

/**
 * Sent alongside the first message(s) to a device, until that device turns the
 * ratchet back to us. Mirrors what initiateSessionForDevice produces and what
 * receiveSession consumes.
 */
export interface X3DHInit {
    identityPublicKey: string;
    ephemeralPublicKey: string;
    /** null when the recipient's device had no unused one-time prekey left. */
    usedOneTimePrekeyId: number | null;
}

/** One recipient device's slice of an encrypted message. */
export interface DeviceCiphertext {
    ciphertext: string;
    nonce: string;
    messageIndex: number;
    myRatchetPub: string;
    x3dhInit?: X3DHInit | null;
}
