/** Only the isolated development journey opts in while the entity host and views are under review. */
export const ENTITY_CORRECTIONS_SHOWN = import.meta.env.DEV && import.meta.env.VITE_E2E_ENTITY_CORRECTIONS === "1";
