/**
 * Personne qui AGIT dans l'espace public, avec la solidité de son identité.
 *
 * `weakLink` vaut `true` quand la requête passe par un compte dont le lien vers
 * la fiche est un rattachement SANS PREUVE (source `request`). Un tel lien
 * donne l'accès « membre » ordinaire mais JAMAIS de droits staff (admin, coach,
 * coordinateur, tables, dérogations). Le paramètre est OBLIGATOIRE partout où
 * des droits staff sont calculés : un oubli est une erreur TypeScript (hotfix
 * du 2026-12-09, voir docs/ACCOUNTS.md).
 */
export interface LicencieSubject {
  id: string;
  weakLink: boolean;
}
