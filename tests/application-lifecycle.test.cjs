const test=require("node:test"),assert=require("node:assert/strict"),load=require("./load-module.cjs");
const {sameShop}=load("lib/application-matches.ts");
const {reviewLane,inLane,applicationGuide,socialOnly}=load("lib/application-review-flow.ts");
const {claimRecoveryStatus}=load("lib/claim-recovery.ts");
const a={business_name:"Studio and Design",street:"123 Main Street Suite 7",zip:"90210-1000",state:"CA",city:"Test",phone:"(310) 555-4444"};
test("matching uses unit, business, phone and ZIP without blocking a different location",()=>{
 const b={...a,zip_code:"90210",street_address:"123 Main St #7",business_name:"Studio & Design LLC",phone:"1231231234"};
 assert.ok(sameShop(a,b));
 for(const variation of [{street_address:"123 Main St #8"},{state:"WA"},{city:"Other"},{business_name:"Studio of Design"},{zip_code:"99999"}])assert.equal(sameShop(a,{...b,...variation}),false);
});
test("queue separates decisions, applicant actions, staff and delivery failures",()=>{
 const row={status:"needs_information",automation:{state:"staff_attention"}};
 assert.equal(reviewLane(row),"staff");
 assert.equal(reviewLane({...row,delivery_hold:true}),"recovery");
 assert.equal(reviewLane({...row,automation:{followup:{started:"now"}}}),"waiting");
 assert.equal(reviewLane({...row,website:"https://instagram.com/shop",automation:{...row.automation,followup:{started:"now"}}}),"staff");
 assert.equal(reviewLane({...row,status:"pending",automation:null}),"new");
 for(const status of ["expired","approved","rejected","resolved"])assert.ok(!inLane({status},"open"));
 assert.ok(inLane({status:"expired"},"expired"));assert.ok(inLane({status:"verified"},"staff"));
});
test("social alternatives remain internal until verified, including mobile privacy",()=>{
 const r={status:"needs_information",details:{mobile_service:true},website:"https://www.instagram.com/studio",install_capabilities:["vinyl-wrap"]};
 const steps=applicationGuide(r,{decision:{missing:["services_on_website","public_business_address"]},independent_review:{summary:"SECRET STAFF NOTE"}});
 assert.ok(socialOnly(r.website));assert.ok(!socialOnly("https://instagram.com.example.test"));
 assert.match(steps.join(" "),/independent/i);assert.doesNotMatch(steps.join(" "),/SECRET|unit/);
 assert.match(applicationGuide(r,{reply:{comment:1}}).join(" "),/received/);
 assert.match(applicationGuide(r,{reply:{comment:1},checked_reply:1}).join(" "),/independent/);
});
test("callback eligibility excludes conflicting, human, agency, portal and verified identities",()=>{
 const r={status:"needs_information",owner_name:"Vicrez Installer Agent (AI)",consent_version:"listing-claim-v1",paused:true,automation_state:"staff_attention",failed_delivery:true,relationship:"owner",recovery_count:0};
 assert.equal(claimRecoveryStatus(r).can_callback,true);
 for(const d of [{ownership_conflict:true},{assigned_to:"staff"},{owner_grant_id:"1"},{consent_version:"owner-profile-v1"},{relationship:"marketing agency"},{status:"verified"},{evidence:{callback_requested:{}}}])assert.ok(!claimRecoveryStatus({...r,...d}).can_callback);
});
