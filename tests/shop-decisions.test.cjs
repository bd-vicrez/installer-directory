const test=require("node:test");
const assert=require("node:assert/strict");
const load=require("./load-module.cjs");
const {randomUUID}=require("node:crypto");

test("mobile service is an explicit city-only application and keeps store validation",()=>{
 const {applicationInput}=load("lib/onboarding.ts");
 const body={request_id:randomUUID(),business_name:"Example Wrap Studio",state:"NC",city:"Charlotte",phone:"9805551234",email:"hello@wrapstudio.test",website:"https://wrapstudio.test",services:["vinyl-wrap"],agreement:true,mobile_service:true};
 const m=applicationInput(body);
 assert.equal(m.street,"");assert.equal(m.zip,"");assert.equal(m.details.mobile_service,true);
 for (const changes of [{mobile_service:"false"},{mobile_service:false},{street:"123 Main Road"},{zip:"28217"},{city:"123 Main Road"},{agreement:false}])
  assert.throws(()=>applicationInput({...body,...changes}));
 const store=applicationInput({...body,mobile_service:false,street:"123 Main Road",zip:"28217"});
 assert.equal(store.details.mobile_service,undefined);
});
test("private update can opt into mobile service without authorizing claims",()=>{
 const {applicantChanges}=load("lib/onboarding-updates.ts");
 const u={note:"We travel to our customers",mobile_service:true};
 assert.equal(applicantChanges(u,"application").mobile_service,true);
 assert.throws(()=>applicantChanges(u,"claim"));
 assert.throws(()=>applicantChanges({...u,changes:{mobile_service:true}},"application"));
});
test("escalated applications keep their earlier staff deadline and can have a default reviewer",()=>{
 const {decorateActions}=load("lib/action-queue.ts");
 const now=Date.now(), key="application:qa";
 const x=decorateActions([{key,kind:"application",created_at:new Date(now)}],[{task_key:key,actor:"Vicrez Installer Agent (AI)",automation_owner:"AI",automation_state:"staff_attention",automation_paused:false,due_at:new Date(now-4000),next_check_at:new Date(now+100000)}],now,{id:"reviewer",display_name:"Staff"})[0];
 assert.equal(x.lane,"staff");assert.equal(x.assigned_to,"reviewer");assert.equal(x.overdue,true);assert.equal(x.automatic_due,false);
});
test("mobile search result has no destination and is labeled",()=>{
 const {toPublicInstaller}=load("lib/public-installers.ts");
 const record=toPublicInstaller({shop_type:"Mobile service area",street_address:"",zip_code:"",city:"Charlotte",state:"NC",lat:null,lng:null,install_capabilities:["vinyl-wrap"]});
 assert.match(record.location_note,/Mobile installation/);
 assert.equal(record.lat,null);assert.equal(record.distance,null);assert.equal(record.quote_available,false);
});
test("monitor connection retries only transient connection errors and stops after three attempts",async()=>{
 const {monitorConnection}=load("lib/verification-watchdog.ts",{"@/lib/notifications":{}});
 const agent={};let hits=0;
 const db={connect:async()=>{if(++hits<3)throw Object.assign(Error(),{code:"ECONNRESET"});return agent}};
 assert.equal(await monitorConnection(db,async()=>{}),agent);assert.equal(hits,3);
 for (const [code,expected] of [["28P01",1],["ECONNRESET",3]]){
  let n=0;await assert.rejects(monitorConnection({connect:async()=>{n++;throw Object.assign(Error(),{code})}},async()=>{}));assert.equal(n,expected);
 }
});
test("summary uses the business support channel without customer or claim links",()=>{
 const {notificationMessage}=load("lib/notifications.ts");
 const v=notificationMessage({kind:"staff",recipient:"bd@vicrez.com",record_id:"qa",reference:"QA",outcome:"installer_summary",public_message:"Decisions for yesterday"});
 assert.equal(v.reply_to.email,"b2bsupport@vicrezcom.zendesk.com");
 assert.equal(v.from.email,"b2bsupport@vicrez.com");
 assert.match(v.subject,/daily shop review/);assert.doesNotMatch(v.content[0].value,/request-status#|claim\/verify#|support@vicrez\.com/);
});
