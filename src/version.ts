import identity from "./build-identity.json";
export const producer=identity as {commit:string|null;builtAt:string|null;version:string;schema:number;notifications:number;strategy:number};
export function compatibility(origin?:typeof producer){
  if(!origin?.commit) return "LEGACY_UNKNOWN";
  if(origin.schema!==producer.schema || origin.notifications!==producer.notifications) return "INCOMPATIBLE";
  if(origin.strategy!==producer.strategy) return "PREVIOUS_UNVERIFIED";
  return producer.commit===origin.commit?"CURRENT":"PREVIOUS_COMPATIBLE";
}
export function footer(origin?:typeof producer) {
  // Never use the running build to relabel an old message whose origin is unknown.
  if (!origin) return "Archivio · versione non registrata";
  if (!origin.commit || !/^[0-9a-f]{40}$/i.test(origin.commit))
    return "Versione " + origin.version + " · revisione non registrata";
  const revision = origin.commit.slice(0, 7);
  return origin.commit === producer.commit ? "Versione " + revision : "Origine del messaggio: " + revision;
}
