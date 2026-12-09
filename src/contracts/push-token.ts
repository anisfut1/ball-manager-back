import { z } from "./zod.js";

/**
 * Champs communs aux jetons push (lien personnel et compte). `platform` est
 * facultatif : l'app iOS publiée ne l'envoie pas.
 */
export const PushPlatformSchema = z.enum(["ios", "android"]).default("ios");

/** APNs : hexadécimal. */
const APNS_TOKEN = /^[0-9a-fA-F]{64,200}$/;
/**
 * FCM : Google ne documente ni longueur ni jeu de caractères. Bornes choisies
 * larges, et sous la taille d'une entrée d'index PostgreSQL.
 */
const FCM_TOKEN = /^[A-Za-z0-9_:-]{20,1024}$/;

export const PushTokenSchema = z.string().max(1024);
export const PushEnvironmentSchema = z.enum(["development", "production"]);

type Issues = { addIssue(issue: { code: "custom"; path: string[]; message: string }): void };

export function checkPushToken(value: { token: string; platform: "ios" | "android" }, ctx: Issues): void {
  const android = value.platform === "android";
  if (!(android ? FCM_TOKEN : APNS_TOKEN).test(value.token)) ctx.addIssue({ code: "custom", path: ["token"], message: android ? "Jeton FCM invalide." : "Jeton APNs invalide." });
}

/** Enregistrement : l'environnement APNs reste obligatoire pour iOS, sans objet pour Android. */
export function checkPushRegistration(value: { token: string; platform: "ios" | "android"; environment?: "development" | "production" }, ctx: Issues): void {
  checkPushToken(value, ctx);
  if (value.platform === "ios" && !value.environment) ctx.addIssue({ code: "custom", path: ["environment"], message: "Environnement APNs requis." });
}
