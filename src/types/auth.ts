/** Authenticated principal shared by application services. */
export interface AuthUser {
  id: string;
  email: string;
  role: string;
  status: string;
  /** The signed-in device (session) this access token belongs to, if any. */
  sessionId?: string | undefined;
}
