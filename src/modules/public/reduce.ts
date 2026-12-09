import { randomUUID } from "node:crypto";

/**
 * Réduction des personnes pour un visiteur NON connecté (audit du 2026-12-09,
 * P-1 / P-2) : prénom entier, nom réduit à l'initiale, jamais de photo. Les
 * champs restent présents avec le même type (clients publiés).
 */

/** « Martin » → « M. » ; accents conservés ; nom composé : première lettre du premier mot ; `null` reste `null`. */
export function lastInitial(lastName: string | null): string | null {
  if (lastName === null) return null;
  const first = Array.from(lastName.trim())[0];
  return first ? `${first.toLocaleUpperCase("fr")}.` : "";
}

export function reduceIdentity<F extends string | null>(firstName: F, lastName: string | null): { firstName: F; lastName: string | null } {
  return { firstName, lastName: lastInitial(lastName) };
}

/** Identifiant visible d'une personne : seulement un majeur connu garde le sien. */
export function reducedId(id: string | null, adult: boolean): string | null {
  return id !== null && adult ? id : null;
}

/**
 * TRANSITOIRE (classement des tables, `licencie.id` non nullable dans le
 * contrat publié) : un mineur anonyme reçoit un UUID aléatoire, différent à
 * chaque requête, qui ne correspond à aucun licencié (la fiche répond 404).
 * À remplacer par `null` quand l'app 1.0.6 et le web seront déployés.
 */
export function opaqueId(): string {
  return randomUUID();
}
