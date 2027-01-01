// Purpose: TypeScript declaration shim for the removed @openauthjs/openauth/pkce module used by legacy code references.
// Data & Logic Flow: declares the generatePKCE function and PkcePair interface so imports of the absent module type-check without a real implementation.
// Key Components: generatePKCE, PkcePair

declare module "@openauthjs/openauth/pkce" {
  interface PkcePair {
    challenge: string;
    verifier: string;
  }

  export function generatePKCE(): Promise<PkcePair>;
}
