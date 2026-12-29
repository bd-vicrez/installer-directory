import unittest,uuid
from unittest.mock import patch
from psycopg2.extras import Json
import test_database
from test_database import make_agent,seed
from rules import fingerprint,decide as app_decide
import claims

class ClaimDatabaseTest(unittest.TestCase):
 setUp=test_database.DatabaseTest.setUp
 def owner_fixture(self,x):
  a,e=seed()
  x.cfg.update(max_applications_per_run=10,max_ai_reviews_per_day=10)
  x.report['claims']=[]
  shop=x.commit_application(a,fingerprint(a),e,app_decide(a,e,[]))['installer_id']
  grant=str(uuid.uuid4())
  x.query("INSERT INTO directory_owner_grants(id,installer_id,email,name,evidence_kind,evidence_id,actor,note) VALUES(%s,%s,%s,'QA owner','claim','qa','QA','QA')",(grant,shop,a['email']))
  def insert_claim(version='claim-v1',owner=None,status='pending'):
   cid=str(uuid.uuid4())
   x.query("INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version,owner_grant_id,status) VALUES(%s,%s,'qa',%s,'QA owner',%s,'owner','Correct listing',%s,%s,%s)",(cid,cid,shop,a['email'],version,owner,status))
   return cid
  return insert_claim,grant,e
 def assert_no_proof_work(self,x):
  self.assertFalse(x.query('SELECT 1 FROM directory_claim_verifications'))
  self.assertFalse(x.query("SELECT 1 FROM directory_notifications WHERE kind='claim' AND outcome<>'received'"))
  self.assertFalse(x.query("SELECT 1 FROM directory_claims WHERE reviewer<>'' OR reviewed_at IS NOT NULL"))
  self.assertFalse(x.query("SELECT 1 FROM directory_automation_cases WHERE kind='claim'"))
  self.assertFalse(x.query("SELECT 1 FROM directory_action_assignments WHERE kind='claim'"))
 def test_worker_skips_owner_edits_before_research_or_attempt_budget(self):
  x=make_agent()
  try:
   insert,grant,_=self.owner_fixture(x)
   insert('owner-profile-v1',grant)
   insert('owner-profile-v1')
   insert('claim-v1',grant,'needs_information')
   with patch('claims.gather') as gather:
    claims.run(x)
    gather.assert_not_called()
   self.assertFalse(x.query("SELECT 1 FROM directory_automation_attempts WHERE application_id LIKE 'claim:%%'"))
   self.assertEqual(x.report['claims'],[]);self.assertEqual(x.report['errors'],[])
   self.assert_no_proof_work(x)
  finally:x.db.close()
 def test_worker_rechecks_owner_markers_on_commit_and_on_research_failure(self):
  x=make_agent()
  try:
   insert,grant,e=self.owner_fixture(x)
   for version,owner in [('owner-profile-v1',None),('claim-v1',grant)]:
    for fail in (False,True):
     with self.subTest(version=version,fail=fail):
      cid=insert()
      def during_research(app,cfg):
       x.query('UPDATE directory_claims SET consent_version=%s,owner_grant_id=%s WHERE id=%s',(version,owner,cid))
       if fail:raise RuntimeError('QA evidence unavailable')
       return e
      x.report.update(claims=[],errors=[])
      with patch('claims.gather',side_effect=during_research) as gather:
       claims.run(x)
       gather.assert_called_once()
      if fail:self.assertEqual(x.report['errors'],[{'claim':'CLM-'+cid[:8].upper(),'error':'RuntimeError'}])
      else:
       self.assertEqual(x.report['errors'],[])
       self.assertEqual(x.report['claims'][0]['result'],'changed_or_human_owned')
      self.assert_no_proof_work(x)
  finally:x.db.close()
 def test_worker_queues_one_proof_without_grant_or_duplicate_review_email(self):
  a,e=seed();x=make_agent()
  try:
   shop=x.commit_application(a,fingerprint(a),e,app_decide(a,e,[]))['installer_id'];cid=str(uuid.uuid4())
   x.query("INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version) VALUES(%s,%s,'qa-payload',%s,'QA owner',%s,'owner','Correct business listing','qa-v1')",(cid,cid,shop,a['email']))
   c=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0];d=claims.decide(c,e)
   # QA harness creates this NOLOGIN role with the production table privileges.
   exists=x.query("SELECT 1 FROM pg_roles WHERE rolname='installer_agent_v1'")
   if exists:x.query('SET ROLE installer_agent_v1')
   self.assertEqual(claims.commit(x,c,e,d),'awaiting_business_confirmation')
   self.assertEqual(claims.commit(x,c,e,d),'awaiting_existing_proof')
   self.assertEqual(x.query('SELECT count(*) n FROM directory_claim_verifications')[0]['n'],1)
   self.assertEqual(x.query('SELECT count(*) n FROM directory_owner_grants')[0]['n'],0)
   self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE outcome='ownership_verification' AND state='pending'")[0]['n'],1)
   self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE kind='claim' AND outcome='needs_information' AND state='pending'")[0]['n'],0)
   self.assertTrue(x.query('SELECT directory_claim_proof_eligible(id) eligible FROM directory_claim_verifications')[0]['eligible'])
  finally:x.db.close()
 def held(self,x):
  a,e=seed();x.cfg.update(max_applications_per_run=6,max_ai_reviews_per_day=20);x.report['claims']=[]
  shop=x.commit_application(a,fingerprint(a),e,app_decide(a,e,[]))['installer_id'];cid=str(uuid.uuid4())
  x.query("INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version) VALUES(%s,%s,'qa',%s,'QA owner',%s,'owner','Correct business listing','listing-claim-v1')",(cid,cid,shop,a['email']))
  row=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0]
  self.assertEqual(claims.commit(x,row,{},dict(reason='business_evidence_incomplete',state='staff_attention')),'staff_attention')
  x.query("UPDATE directory_automation_cases SET next_check_at=NOW()-INTERVAL '1 day' WHERE task_key=%s",('claim:'+cid,))
  return cid,e
 def test_stale_contact_and_misleading_ready_flag_cannot_queue_a_proof(self):
  x=make_agent()
  try:
   cid,e=self.held(x)
   x.query("UPDATE directory_automation_cases SET state='recovery_requested',paused=false WHERE task_key=%s",('claim:'+cid,))
   c=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0]
   d=claims.decide(c,e);self.assertEqual(d['state'],'awaiting_business_confirmation')
   for field in ('email','relationship','consent_version','consent_at'):
    self.assertEqual(claims.commit(x,{**c,field:'stale'},e,d),'changed_or_human_owned')
   self.assertEqual(claims.commit(x,c,{},d),'staff_attention')
   self.assertFalse(x.query('SELECT 1 FROM directory_claim_verifications'))
   self.assertFalse(x.query('SELECT 1 FROM directory_owner_grants'))
  finally:x.db.close()
 def test_bounced_contact_blocks_proof_and_holds_status_notice(self):
  x=make_agent()
  try:
   cid,e=self.held(x)
   x.query("UPDATE directory_notifications SET state='not_delivered' WHERE record_id=%s",(cid,))
   x.query("UPDATE directory_automation_cases SET state='recovery_requested',paused=false WHERE task_key=%s",('claim:'+cid,))
   x.query("UPDATE directory_claims SET public_message='Earlier notice' WHERE id=%s",(cid,))
   x.query("UPDATE directory_notifications SET state='not_delivered' WHERE record_id=%s",(cid,))
   c=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0]
   self.assertEqual(claims.commit(x,c,e,claims.decide(c,e)),'staff_attention')
   self.assertFalse(x.query('SELECT 1 FROM directory_claim_verifications'))
   self.assertFalse(x.query('SELECT 1 FROM directory_owner_grants'))
   self.assertFalse(x.query("SELECT 1 FROM directory_notifications WHERE kind='claim' AND state='pending'"))
   self.assertEqual(len(x.query("SELECT 1 FROM directory_notifications WHERE kind='claim' AND state='held'")),1)
   self.assertEqual(x.case('claim:'+cid)['evidence']['decision']['reason'],'delivery_hold')
  finally:x.db.close()
 def test_paused_recheck_is_private_bounded_and_does_not_send(self):
  x=make_agent()
  try:
   cid,e=self.held(x)
   prior=x.query('SELECT count(*) n FROM directory_notifications')
   with patch('claims.gather',return_value=e) as gather:
    claims.run(x);claims.run(x)
    self.assertEqual(gather.call_count,1);self.assertEqual(gather.call_args.args[0]['email'],'')
   case=x.case('claim:'+cid)
   self.assertTrue(case['paused']);self.assertTrue(case['evidence']['automatic_recheck']['matches'])
   self.assertEqual(prior,x.query('SELECT count(*) n FROM directory_notifications'))
   self.assertFalse(x.query('SELECT 1 FROM directory_claim_verifications'));self.assertFalse(x.query('SELECT 1 FROM directory_owner_grants'))
  finally:x.db.close()
 def corrected(self,x,cid,kind='installer',action='listing_corrected'):
  x.query("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note)
   SELECT %s,installer_id,'QA staff',%s,'Checked correction' FROM directory_claims WHERE id=%s""",(kind,action,cid))
 def test_correction_after_a_recheck_refreshes_evidence_once_without_releasing_hold(self):
  x=make_agent()
  try:
   cid,e=self.held(x);key='claim:'+cid
   url='https://wrapstudio.test/contact-us'
   x.query("UPDATE directory_claims SET details=%s WHERE id=%s",(Json({'applicant_update':{'evidence_url':url,'note':'Private note'}}),cid))
   before=x.query('SELECT id,state FROM directory_notifications ORDER BY id')
   with patch('claims.gather',return_value=e) as gather:
    claims.run(x)
    self.assertEqual(gather.call_args.args[0]['details'],{'applicant_update':{'evidence_url':url}})
    self.assertEqual(gather.call_args.args[0]['email'],'')
    self.corrected(x,cid,'listing-correction','rejected')
    claims.run(x);self.assertEqual(gather.call_count,1)
    self.corrected(x,cid,'listing-correction','approved')
    # A later support reply is not an evidence review.
    x.query("UPDATE directory_automation_cases SET updated_at=NOW(),next_check_at=NOW()+INTERVAL '6 days' WHERE task_key=%s",(key,))
    claims.run(x);claims.run(x);self.assertEqual(gather.call_count,2)
    self.assertEqual(gather.call_args.args[0]['details'],{'applicant_update':{'evidence_url':url}})
    self.corrected(x,cid)
    x.query("UPDATE directory_automation_cases SET evidence=evidence||%s WHERE task_key=%s",(Json({'callback_requested':True}),key))
    claims.run(x);self.assertEqual(gather.call_count,2)
   self.assertEqual(x.case(key)['state'],'staff_attention');self.assertTrue(x.case(key)['paused'])
   self.assertEqual(before,x.query('SELECT id,state FROM directory_notifications ORDER BY id'))
   self.assertFalse(x.query('SELECT 1 FROM directory_claim_verifications'));self.assertFalse(x.query('SELECT 1 FROM directory_owner_grants'))
  finally:x.db.close()
 def test_audited_correction_can_precede_due_date_but_does_not_repeat_after_outage(self):
  x=make_agent()
  try:
   cid,e=self.held(x);key='claim:'+cid
   x.query("UPDATE directory_automation_cases SET next_check_at=NOW()+INTERVAL '6 days' WHERE task_key=%s",(key,))
   x.query("INSERT INTO directory_automation_attempts(application_id) VALUES (%s)",(key,))
   with patch('claims.gather',side_effect=TimeoutError()) as gather:
    claims.run(x);gather.assert_not_called()
    self.corrected(x,cid)
    claims.run(x);claims.run(x);self.assertEqual(gather.call_count,1)
    self.assertNotIn('automatic_recheck',x.case(key)['evidence'])
    x.query("UPDATE directory_action_assignments SET actor='QA staff' WHERE task_key=%s",(key,))
    self.corrected(x,cid);claims.run(x);self.assertEqual(gather.call_count,1)
   self.assertTrue(x.case(key)['paused'])
  finally:x.db.close()
 def test_held_failures_are_bounded_and_keep_claim_paused(self):
  x=make_agent()
  try:
   cid,e=self.held(x)
   with patch('claims.gather',side_effect=TimeoutError()) as gather:
    claims.run(x);claims.run(x)
    self.assertEqual(gather.call_count,1)
    x.query("UPDATE directory_automation_cases SET next_check_at=now()-INTERVAL '6 days' WHERE task_key=%s",('claim:'+cid,))
    for _ in range(2):
     x.query("UPDATE directory_automation_attempts SET created_at=created_at-INTERVAL '13 hours'")
     claims.run(x)
    self.assertEqual(gather.call_count,2)
   self.assertTrue(x.case('claim:'+cid)['paused'])
   self.assertNotIn('automatic_recheck',x.case('claim:'+cid)['evidence'])
  finally:x.db.close()
 def test_paused_recheck_stops_on_takeover_or_conflict(self):
  x=make_agent()
  try:
   cid,e=self.held(x)
   def takeover(*args):
    x.query("UPDATE directory_action_assignments SET actor='QA staff' WHERE task_key=%s",('claim:'+cid,))
    return e
   with patch('claims.gather',side_effect=takeover) as gather:
    claims.run(x);claims.run(x)
    self.assertEqual(gather.call_count,1)
   self.assertNotIn('automatic_recheck',x.case('claim:'+cid)['evidence'])
   x.query("UPDATE directory_action_assignments SET actor=%s WHERE task_key=%s",(claims.ACTOR,'claim:'+cid))
   x.query("UPDATE directory_automation_cases SET evidence=%s WHERE task_key=%s",(Json({'decision':{'reason':'ownership_conflict'}}),'claim:'+cid))
   with patch('claims.gather') as gather:
    claims.run(x);gather.assert_not_called()
   self.assertTrue(x.case('claim:'+cid)['paused'])
  finally:x.db.close()
 def test_staff_takeover_prevents_proof_queue(self):
  a,e=seed();x=make_agent()
  try:
   shop=x.commit_application(a,fingerprint(a),e,app_decide(a,e,[]))['installer_id'];cid=str(uuid.uuid4())
   x.query("INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version) VALUES(%s,%s,'qa',%s,'QA owner',%s,'owner','Correct business listing','qa-v1')",(cid,cid,shop,a['email']))
   c=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0];d=claims.decide(c,e)
   x.query("INSERT INTO directory_action_assignments(task_key,kind,record_id,actor) VALUES(%s,'claim',%s,'QA human')",('claim:'+cid,cid))
   self.assertEqual(claims.commit(x,c,e,d),'changed_or_human_owned');self.assertEqual(x.query('SELECT count(*) n FROM directory_claim_verifications')[0]['n'],0)
  finally:x.db.close()
 def test_explicit_recovery_gets_fresh_evidence_and_a_different_proof(self):
  a,e=seed();x=make_agent()
  try:
   shop=x.commit_application(a,fingerprint(a),e,app_decide(a,e,[]))['installer_id'];cid=str(uuid.uuid4())
   x.query("INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version) VALUES(%s,%s,'qa-payload',%s,'QA owner',%s,'owner','Correct business listing','qa-v1')",(cid,cid,shop,a['email']))
   c=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0]
   self.assertEqual(claims.commit(x,c,e,claims.decide(c,e)),'awaiting_business_confirmation')
   old=x.query('SELECT id FROM directory_claim_verifications WHERE claim_id=%s',(cid,))[0]['id']
   x.query("UPDATE directory_claim_verifications SET cancelled_at=NOW(),expires_at=NOW()-INTERVAL '1 hour' WHERE id=%s",(old,))
   x.query("UPDATE directory_automation_cases SET state='recovery_requested',paused=false WHERE task_key=%s",('claim:'+cid,))
   x.query("INSERT INTO directory_claim_recovery_requests(id,claim_id,kind) VALUES(%s,%s,'renewal')",(str(uuid.uuid4()),cid))
   if x.query("SELECT 1 FROM pg_roles WHERE rolname='installer_agent_v1'"):x.query('SET ROLE installer_agent_v1')
   self.assertEqual(claims.commit(x,c,e,claims.decide(c,e)),'awaiting_business_confirmation')
   rows=x.query('SELECT id,directory_claim_proof_eligible(id) eligible FROM directory_claim_verifications WHERE claim_id=%s',(cid,))
   self.assertEqual(len(rows),2);self.assertEqual(sum(r['eligible'] for r in rows),1)
   self.assertFalse(next(r['eligible'] for r in rows if r['id']==old))
   self.assertEqual(x.query('SELECT count(*) n FROM directory_owner_grants')[0]['n'],0)
  finally:x.db.close()
if __name__=='__main__':unittest.main()
