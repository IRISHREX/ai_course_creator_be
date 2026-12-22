import { Router } from "express";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "../db.js";
import { signToken, requireAuth, AuthedRequest } from "../auth.js";
import { env } from "../env.js";
import { HttpError } from "../http.js";
import { body } from "../validation.js";

export const authRouter = Router();

const TRIAL_MS = 7 * 24 * 60 * 60 * 1000;

async function getDefaultTrialMs(): Promise<number> {
  const row = await prisma.appConfig.findUnique({ where: { key: "defaultTrialDays" } });
  const days = typeof row?.value === "number" && row.value >= 1 ? row.value : 7;
  return days * 24 * 60 * 60 * 1000;
}

function computeAccess(user: any, roles: string[] = []) {
  const isAdmin = roles.includes("admin") || roles.includes("super_admin");
  const status = user?.accessStatus || "trial";
  const trialEndsAt = user?.trialEndsAt ? new Date(user.trialEndsAt) : new Date(Date.now() + TRIAL_MS);
  const trialActive = status === "trial" && trialEndsAt.getTime() > Date.now();
  const hasAccess = isAdmin || status === "approved" || trialActive;
  return {
    accessStatus: isAdmin ? "approved" : status,
    trialEndsAt: trialEndsAt.toISOString(),
    hasAccess,
  };
}

authRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  next();
});

const Creds = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
  displayName: z.string().min(1).max(120).optional(),
});

authRouter.post("/signup", async (req, res) => {
  const { email, password, displayName } = body(Creds, req);
  const lower = email.toLowerCase();

  const existing = await prisma.user.findUnique({ where: { email: lower } });
  if (existing) throw new HttpError(409, "Email already in use", "EMAIL_IN_USE");

  const passwordHash = await bcrypt.hash(password, 10);
  const isSuper = env.SUPER_ADMIN_EMAILS.includes(lower);
  const trialMs = await getDefaultTrialMs();
  const user = await prisma.user.create({
    data: {
      email: lower,
      passwordHash,
      displayName: displayName || lower.split("@")[0],
      authProvider: "email",
      accessStatus: isSuper ? "approved" : "trial",
      trialEndsAt: new Date(Date.now() + trialMs),
      inviteToken: randomUUID(),
      roles: { create: [{ role: "user" }] },
    },
  });

  if (isSuper) {
    await prisma.userRole.createMany({
      data: [{ userId: user.id, role: "admin" }, { userId: user.id, role: "super_admin" }],
      skipDuplicates: true,
    });
  }

  const roles = isSuper ? ["user", "admin", "super_admin"] : ["user"];
  const token = signToken({ sub: user.id, email: user.email });
  res.json({
    token,
    user: { id: user.id, email: user.email, displayName: user.displayName, authProvider: user.authProvider, ...computeAccess(user, roles) },
  });
});

authRouter.post("/login", async (req, res) => {
  const { email, password } = body(Creds.pick({ email: true, password: true }), req);
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) throw new HttpError(401, "Invalid credentials", "INVALID_CREDENTIALS");

  const passwordHash = typeof user.passwordHash === "string" ? user.passwordHash : String(user.passwordHash ?? "");
  if (!passwordHash) throw new HttpError(401, "Please sign in with your OAuth provider", "OAUTH_ACCOUNT");
  const ok = await bcrypt.compare(password, passwordHash);
  if (!ok) throw new HttpError(401, "Invalid credentials", "INVALID_CREDENTIALS");

  const roleRows = await prisma.userRole.findMany({ where: { userId: user.id } });
  const roles = roleRows.map((r: any) => r.role);
  const token = signToken({ sub: user.id, email: user.email });
  res.json({
    token,
    user: { id: user.id, email: user.email, displayName: user.displayName, authProvider: user.authProvider || "email", ...computeAccess(user, roles) },
  });
});

authRouter.get("/me", requireAuth, async (req: AuthedRequest, res) => {
  let user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { id: true, email: true, displayName: true, authProvider: true, accessStatus: true, trialEndsAt: true, createdAt: true },
  });
  if (user && user.accessStatus === "trial" && user.trialEndsAt && new Date(user.trialEndsAt).getTime() <= Date.now()) {
    const isAdmin = req.user!.roles.includes("admin") || req.user!.roles.includes("super_admin");
    if (!isAdmin) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { accessStatus: "blocked" },
        select: { id: true, email: true, displayName: true, authProvider: true, accessStatus: true, trialEndsAt: true, createdAt: true },
      });
    }
  }
  res.json({ user: user ? { ...user, ...computeAccess(user, req.user!.roles) } : null, roles: req.user!.roles });
});

authRouter.patch("/me", requireAuth, async (req: AuthedRequest, res) => {
  const parsed = body(z.object({ displayName: z.string().min(1).max(120) }), req);
  const user = await prisma.user.update({
    where: { id: req.user!.id },
    data: { displayName: parsed.displayName },
    select: { id: true, email: true, displayName: true, authProvider: true, accessStatus: true, trialEndsAt: true, createdAt: true },
  });
  res.json({ user: { ...user, ...computeAccess(user, req.user!.roles) }, roles: req.user!.roles });
});

authRouter.post("/accept-invite", async (req, res) => {
  const { inviteToken } = body(z.object({ inviteToken: z.string().min(8).max(200) }), req);
  const user = await prisma.user.findFirst({ where: { inviteToken } });
  if (!user) throw new HttpError(404, "Invalid or expired approval link", "INVALID_INVITE");

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { accessStatus: "approved" },
  });
  const roleRows = await prisma.userRole.findMany({ where: { userId: updated.id } });
  const roles = roleRows.map((r: any) => r.role);
  const token = signToken({ sub: updated.id, email: updated.email });
  res.json({
    ok: true,
    token,
    user: { id: updated.id, email: updated.email, displayName: updated.displayName, authProvider: updated.authProvider || "email", ...computeAccess(updated, roles) },
  });
});

authRouter.get("/guest-limit", async (_req, res) => {
  const row = await prisma.appConfig.findUnique({ where: { key: "guestReadLimitSeconds" } });
  const seconds = typeof row?.value === "number" ? row.value : 120;
  res.json({ guestReadLimitSeconds: seconds });
});

authRouter.get("/oauth/providers", (_req, res) => {
  res.json({
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    facebook: Boolean(env.FACEBOOK_APP_ID && env.FACEBOOK_APP_SECRET),
    github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
  });
});

function encodeState(payload: Record<string, string>) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeState(raw: string): Record<string, string> {
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

function oauthCallbackUrl(provider: string) {
  return `${env.API_URL}/auth/oauth/${provider}/callback`;
}

authRouter.get("/oauth/:provider", (req, res) => {
  const provider = String(req.params.provider || "").toLowerCase();
  const redirect = typeof req.query.redirect === "string" ? req.query.redirect : "/courses";
  const state = encodeState({ provider, redirect });
  const callback = oauthCallbackUrl(provider);

  if (provider === "google") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return res.redirect(`${env.APP_URL}/auth?oauth_error=${encodeURIComponent("Google OAuth is not configured on the server yet.")}`);
    }
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
    url.searchParams.set("redirect_uri", callback);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    return res.redirect(url.toString());
  }

  if (provider === "facebook") {
    if (!env.FACEBOOK_APP_ID || !env.FACEBOOK_APP_SECRET) {
      return res.redirect(`${env.APP_URL}/auth?oauth_error=${encodeURIComponent("Facebook OAuth is not configured on the server yet.")}`);
    }
    const url = new URL("https://www.facebook.com/v19.0/dialog/oauth");
    url.searchParams.set("client_id", env.FACEBOOK_APP_ID);
    url.searchParams.set("redirect_uri", callback);
    url.searchParams.set("scope", "email,public_profile");
    url.searchParams.set("state", state);
    return res.redirect(url.toString());
  }

  if (provider === "github") {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return res.redirect(`${env.APP_URL}/auth?oauth_error=${encodeURIComponent("GitHub OAuth is not configured on the server yet.")}`);
    }
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    url.searchParams.set("redirect_uri", callback);
    url.searchParams.set("scope", "read:user user:email");
    url.searchParams.set("state", state);
    return res.redirect(url.toString());
  }

  return res.redirect(`${env.APP_URL}/auth?oauth_error=${encodeURIComponent("Unsupported OAuth provider.")}`);
});

async function fetchOAuthProfile(provider: string, code: string): Promise<{ email: string; displayName: string; providerId: string }> {
  const callback = oauthCallbackUrl(provider);

  if (provider === "google") {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: callback,
        grant_type: "authorization_code",
      }),
    });
    const tokenData: any = await tokenRes.json().catch(() => null);
    if (!tokenData?.access_token) throw new Error("Failed to exchange Google OAuth code");
    const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile: any = await userRes.json();
    if (!profile?.email) throw new Error("Google account did not provide an email");
    return { email: String(profile.email).toLowerCase(), displayName: profile.name || profile.email.split("@")[0], providerId: String(profile.id || "") };
  }

  if (provider === "facebook") {
    const tokenUrl = new URL("https://graph.facebook.com/v19.0/oauth/access_token");
    tokenUrl.searchParams.set("client_id", env.FACEBOOK_APP_ID);
    tokenUrl.searchParams.set("client_secret", env.FACEBOOK_APP_SECRET);
    tokenUrl.searchParams.set("redirect_uri", callback);
    tokenUrl.searchParams.set("code", code);
    const tokenRes = await fetch(tokenUrl.toString());
    const tokenData: any = await tokenRes.json().catch(() => null);
    if (!tokenData?.access_token) throw new Error("Failed to exchange Facebook OAuth code");
    const userUrl = new URL("https://graph.facebook.com/me");
    userUrl.searchParams.set("fields", "id,name,email");
    userUrl.searchParams.set("access_token", tokenData.access_token);
    const userRes = await fetch(userUrl.toString());
    const profile: any = await userRes.json();
    const email = profile?.email ? String(profile.email).toLowerCase() : `fb_${profile?.id || randomUUID()}@oauth.local`;
    return { email, displayName: profile?.name || "Facebook User", providerId: String(profile?.id || "") };
  }

  if (provider === "github") {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: callback,
      }),
    });
    const tokenData: any = await tokenRes.json().catch(() => null);
    if (!tokenData?.access_token) throw new Error("Failed to exchange GitHub OAuth code");
    const headers = { Authorization: `Bearer ${tokenData.access_token}`, "User-Agent": "AI-Course-Creator" };
    const [userRes, emailsRes] = await Promise.all([
      fetch("https://api.github.com/user", { headers }),
      fetch("https://api.github.com/user/emails", { headers }),
    ]);
    const profile: any = await userRes.json();
    const emails: any[] = await emailsRes.json().catch(() => []);
    const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) || emails[0] : null;
    const email = String(primary?.email || profile?.email || `${profile?.login || randomUUID()}@users.noreply.github.com`).toLowerCase();
    return { email, displayName: profile?.name || profile?.login || "GitHub User", providerId: String(profile?.id || "") };
  }

  throw new Error("Unsupported OAuth provider");
}

authRouter.get("/oauth/:provider/callback", async (req, res) => {
  const provider = String(req.params.provider || "").toLowerCase();
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = decodeState(typeof req.query.state === "string" ? req.query.state : "");
  const redirect = state.redirect || "/courses";

  if (!code) {
    return res.redirect(`${env.APP_URL}/auth?oauth_error=${encodeURIComponent("OAuth authorization was cancelled or missing code.")}`);
  }

  try {
    const profile = await fetchOAuthProfile(provider, code);
    let user = await prisma.user.findUnique({ where: { email: profile.email } });
    if (!user) {
      const isSuper = env.SUPER_ADMIN_EMAILS.includes(profile.email);
      const trialMs = await getDefaultTrialMs();
      user = await prisma.user.create({
        data: {
          email: profile.email,
          passwordHash: "",
          displayName: profile.displayName,
          authProvider: provider,
          providerId: profile.providerId,
          accessStatus: isSuper ? "approved" : "trial",
          trialEndsAt: new Date(Date.now() + trialMs),
          inviteToken: randomUUID(),
          roles: { create: [{ role: "user" }] },
        },
      });
    }
    const token = signToken({ sub: user.id, email: user.email });
    return res.redirect(`${env.APP_URL}/auth?oauth_token=${encodeURIComponent(token)}&redirect=${encodeURIComponent(redirect)}`);
  } catch (err: any) {
    return res.redirect(`${env.APP_URL}/auth?oauth_error=${encodeURIComponent(err?.message || "OAuth sign-in failed")}`);
  }
});
