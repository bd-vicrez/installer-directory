import type { Pool } from "pg";
function clean(v: string) {
  return v.toLowerCase().replace(/&/g," and ").replace(/[^a-z0-9]+/g," ").trim();
}
function shop(v:string) {
  return clean(v).replace(/\b(the|inc|llc|ltd|corp)\b/g,"").replace(/ /g,"");
}
function address(v:string) {
  const aliases: Record<string,string>={road:"rd",avenue:"ave",street:"st",drive:"dr",boulevard:"blvd",suite:"unit",ste:"unit",north:"n",south:"s",east:"e",west:"w"};
  return clean(v.replace(/#/g," unit ")).split(" ").map(w=>aliases[w]||w).join(" ");
}
export function sameShop(a:any,b:any) {
  if(a.state!==b.state || clean(a.city)!==clean(b.city)) return false;
  const phone=a.phone.replace(/\D/g,"").slice(-10);
  const samePhone=phone.length===10 && phone===String(b.phone||"").replace(/\D/g,"").slice(-10);
  const sameName=shop(a.business_name).length>=3 && shop(a.business_name)===shop(b.business_name);
  const sameAddress=a.street && b.street_address && a.zip.slice(0,5)===String(b.zip_code).slice(0,5)
    && address(a.street)===address(b.street_address);
  return Boolean((sameName && (samePhone || sameAddress)) || (samePhone && sameAddress));
}
export async function publicMatches(db: Pool,app:any) {
  // Retries must return the original receipt even after the listing was published.
  const results=await db.query(
    `SELECT id,slug,business_name,city,state,phone,street_address,zip_code FROM installers
      WHERE status='active' AND state=$1 AND lower(trim(city))=lower(trim($2))
      AND NOT EXISTS(SELECT 1 FROM applications WHERE request_id=$3)`,
    [app.state,app.city,app.request_id],
  );
  return results.rows.filter(b=>sameShop(app,b)).slice(0,3)
    .map(({id,slug,business_name,city,state})=>({id,slug,business_name,city,state}));
}
