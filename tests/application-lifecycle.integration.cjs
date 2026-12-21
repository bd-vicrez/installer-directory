// Recording mail transport and a dedicated disposable PostgreSQL instance only.
const test=require("node:test"),assert=require("node:assert/strict"),load=require("./load-module.cjs"),
 {Pool}=require("pg"),{randomUUID}=require("node:crypto"),fs=require("node:fs");
const cfg=JSON.parse(fs.readFileSync(process.env.INSTALLER_QA_CONFIG,"utf8"));
assert.equal(cfg.host,"127.0.0.1"); assert.equal(cfg.dbname,"installer_agent_qa");
const db=new Pool({...cfg,database:cfg.dbname}),actor="Vicrez Installer Agent (AI)";
const mocks={"@/lib/db":{getPool:()=>db},"@/lib/directory-rfq":{UUID:/^[0-9a-f-]{36}$/i,rfqConfig:()=>({secret:"test-only-key".repeat(5)}),sameOrigin:()=>true,withinRateLimit:async()=>true}};
const route=name=>load("app/api/"+name+"/route.ts",mocks).POST;
async function submit(name,data,expected=200){
 const r=await route(name)(new Request("https://qa.test/api/"+name,{method:"POST",body:JSON.stringify(data),headers:{Origin:"https://qa.test"}}));
 const out=await r.json();assert.equal(r.status,expected,JSON.stringify(out.error));return out;
}
async function one(sql,p=[]){return (await db.query(sql,p)).rows[0]}
const app=()=>({business_name:"QA Film Studio",state:"NC",city:"Charlotte",street:"147 Sample St",zip:"28217",phone:"9805551234",email:randomUUID()+"@example.test",services:["vinyl-wrap"],instagram:"@qa",agreement:true,request_id:randomUUID(),installation_evidence:"https://example.test/portfolio"});
async function listing(a){
 const id=randomUUID();
 await db.query(`INSERT INTO installers(id,legacy_id,business_name,slug,city,state,street_address,zip_code,phone,status,date_added,updated_at,install_capabilities)
 VALUES($1,$1,$2,$1,$3,$4,$5,$6,$7,'active','today',NOW(),ARRAY['vinyl-wrap'])`,[id,a.business_name,a.city,a.state,a.street,a.zip,a.phone]);
 return id;
}
test.after(()=>db.end());
test("matching public listing prevents insert, preserves retries and supports separate sites",async()=>{
 const a=app(),shop=await listing(a);
 const review=await submit("applications",a,409);
 assert.ok(review.matches.some(x=>x.id===shop)); assert.ok(!("email" in review.matches[0]));
 assert.ok(!await one("SELECT id FROM applications WHERE request_id=$1",[a.request_id]));
 const res=await submit("applications",{...a,distinct_location:review.confirmation});
 const replay=await submit("applications",a);assert.equal(replay.application_id,res.application_id);
 const status=await submit("onboarding-status",{token:res.token});
 assert.equal(status.reference,res.application_id);assert.match(status.reference,/^APP-\d+$/);
 const mail=await one("SELECT reference FROM directory_notifications WHERE recipient=$1",[a.email]);
 assert.equal(mail.reference,res.application_id);
});
test("private status uses current evidence and preserves a staff message or hold",async()=>{
 const a={...app(),city:"Review City"},r=await submit("applications",a);
 const id=(await one("select id from applications where request_id=$1",[a.request_id])).id;
 await db.query("update applications set status='needs_information',reviewed_at=now(),reviewer=$1,public_message='Old duplicate warning' where id=$2",[actor,id]);
 const ev={followup:{started:new Date().toISOString()},decision:{reason:"evidence_incomplete",missing:["services_on_website"]},independent_review:{summary:"Staff only"}};
 await db.query(`insert into directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,evidence,paused) values('application:'||$1,'application',$1,$2,'QA','staff_attention','test',NOW(),$3,false)`,[id,actor,ev]);
 const state=()=>submit("onboarding-status",{token:r.token});
 let current=await state();
 assert.ok(current.response_start);assert.equal(current.reference,r.application_id);
 assert.match(current.steps.join(" "),/installation/);
 assert.doesNotMatch(JSON.stringify(current),/Old duplicate warning|Staff only/);
 await db.query("update directory_notifications set state='held' where record_id=$1",[id]);
 assert.equal((await state()).response_start,null);
 await db.query("update applications set reviewer='Staff',public_message='Call staff first' where id=$1",[id]);
 current=await state();assert.equal(current.public_message,"Call staff first");assert.deepEqual(current.steps,[]);
 await db.query("update applications set status='expired' where id=$1",[id]);
 assert.equal((await state()).can_update,false);
});
test("only expired automated applications can reopen and simultaneous retries leave one update",async()=>{
 const a={...app(),city:"New City"},r=await submit("applications",a);
 const id=(await one("select id from applications where request_id=$1",[a.request_id])).id;
 await db.query("UPDATE applications SET status='expired',reviewed_at=NOW(),reviewer=$1 WHERE id=$2",[actor,id]);
 await db.query(`insert into directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,evidence,paused) values('application:'||$1,'application',$1,$2,'QA','expired','test',NOW(),'{"followup":{"notice":"qa"}}',true)`,[id,actor]);
 const start=await submit("onboarding-status",{token:r.token});assert.equal(start.can_update,true);
 const edit={token:r.token,revision:start.revision,request_id:randomUUID(),agreement:true,note:"New portfolio showing installation work",evidence_url:"https://example.test/portfolio"};
 await submit("onboarding-update",edit,409);
 await Promise.all([1,2].map(()=>submit("onboarding-update",{...edit,reopen:true})));
 const result=await submit("onboarding-status",{token:r.token});assert.equal(result.status,"pending");assert.equal(result.reference,r.application_id);
 assert.equal((await one("select count(*)::int n from directory_onboarding_updates where record_id=$1",[id])).n,1);
 assert.equal((await one("select paused from directory_automation_cases where record_id=$1",[id])).paused,false);
 assert.equal((await one("select count(*)::int n from directory_notifications where record_id=$1 and outcome='pending' and state='pending'",[id])).n,0);
 await db.query("update applications set status='rejected',reviewed_at=NOW() where id=$1",[id]);
 await submit("onboarding-update",{...edit,request_id:randomUUID(),reopen:true},409);
});
test("failed ownership proof offers a callback without another email or grant",async()=>{
 const a=app(),shop=await listing({...a,city:"Other"}),id=randomUUID(),v=randomUUID();
 await db.query(`insert into directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version,status,reviewer) values($1,$1,'qa',$2,'QA',$3,'owner','Correct shop','listing-claim-v1','needs_information',$4)`,[id,shop,a.email,actor]);
 await db.query(`insert into directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,evidence,paused) values('claim:'||$1,'claim',$1,$2,'QA','awaiting_business_confirmation','test',NOW(),'{}',false)`,[id,actor]);
 await db.query(`insert into directory_claim_verifications(id,claim_id,recipient,claim_payload_hash,shop_snapshot,evidence,expires_at) select $1,$2,$3,'qa',directory_shop_identity(i),'{}',now()+interval '1 day' from installers i where id=$4`,[v,id,a.email,shop]);
 await db.query("update directory_notifications set state='not_delivered' where recipient=$1",[a.email]);
 const token=load("lib/onboarding.ts",mocks).statusToken("claim",id,new Date()),status=await submit("onboarding-status",{token});
 assert.ok(status.recovery.can_callback);
 const data={token,request_id:randomUUID(),confirm:true,callback:true};
 await Promise.all([1,2].map(()=>submit("claims/recovery",data)));
 assert.ok((await submit("onboarding-status",{token})).recovery.callback_requested);
 assert.ok((await one("select cancelled_at from directory_claim_verifications where id=$1",[v])).cancelled_at);
 assert.equal((await one("select count(*)::int n from directory_owner_grants where installer_id=$1",[shop])).n,0);
 assert.equal((await one("select count(*)::int n from directory_notifications where recipient=$1 and state<>'not_delivered'",[a.email])).n,0);
 assert.equal((await one("select count(*)::int n from directory_review_audit where action='callback_requested' and record_id=$1",[id])).n,1);
});
test("reminders require current eligibility and send B2B details only",async()=>{
 const a={...app(),city:"QA City"},r=await submit("applications",a);
 const id=(await one("select id from applications where request_id=$1",[a.request_id])).id;
 await db.query("update applications set status='needs_information',reviewed_at=NOW(),public_message='Need photos',reviewer=$2 where id=$1",[id,actor]);
 const receipt=await one("update directory_notifications set state='delivered',delivered_at=now() where record_id=$1 and outcome='needs_information' returning id",[id]);
 await db.query(`insert into directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,fingerprint,evidence,paused) values('application:'||$1,'application',$1,$2,'QA','staff_attention','test',NOW(),'fp',$3,false)`,[id,actor,JSON.stringify({followup:{fingerprint:"fp",notice:receipt.id}})]);
 await db.query("insert into directory_action_assignments(task_key,kind,record_id,actor) values('application:'||$1,'application',$1,$2)",[id,actor]);
 await db.query("insert into directory_operation_runs(name,ok,details) values('installer-support-sync',true,'{}') on conflict(name) do update set ok=true,checked_at=now()");
 const prefix="application:"+id+":followup:"+receipt.id+":";
 Object.assign(process.env,{SENDGRID_API_KEY:"test-only",DIRECTORY_NOTIFICATIONS_ENABLED:"1"});
 const {processNotifications}=load("lib/notifications.ts",mocks);const mail=[];
 for(const outcome of ["application_reminder","application_final"]){
  await db.query("insert into directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message) values($1,'application',$2,$3,$4,$5,'Verify shop address')",[prefix+outcome,id,a.email,r.application_id,outcome]);
  if(outcome==="application_final")await db.query("update directory_notifications set state='held' where recipient=$1 and outcome='received'",[a.email]);
  await processNotifications(db,async (u,o)=>{mail.push(JSON.parse(o.body));return new Response(null,{status:202,headers:{"x-message-id":"qa-only"}})},prefix);
 }
 assert.equal(mail.length,1);assert.ok(mail[0].subject.includes(r.application_id));assert.equal(mail[0].reply_to.email,"b2bsupport@vicrezcom.zendesk.com");
 assert.match(mail[0].content[0].value,/Verify shop address/);assert.equal(mail[0].tracking_settings.click_tracking.enable,false);
});
