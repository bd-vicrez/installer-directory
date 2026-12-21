"""Integration tests only run against the explicitly named disposable local QA database."""
import os,json,unittest,uuid
from unittest.mock import patch
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import psycopg2
from psycopg2.extras import RealDictCursor,Json
import agent
from rules import ACTOR,fingerprint,decide
from test_rules import fixture

def db():
 cfg=json.loads(Path(os.environ.get('INSTALLER_QA_CONFIG','/root/installer-operations/agent/state/qa-config.json')).read_text())
 assert cfg['dbname']=='installer_agent_qa' and cfg['host']=='127.0.0.1'
 return psycopg2.connect(**cfg)
def make_agent():
 a=object.__new__(agent.Agent);a.cfg={'owner_name':'QA owner','owner_email':'qa@example.test','owner_zendesk_id':1,'max_messages_per_run':6};a.db=db();a.live=True;a.report={'messages':[],'errors':[]};return a
def seed():
 a,e=fixture();a['id']='qa-'+str(uuid.uuid4());a['status']='pending';a['reviewer']='';a['public_message']='';a['installer_id']=None
 with db() as c:
  with c.cursor() as q:
   q.execute("INSERT INTO applications(id,application_id,business_name,street_address,city,state,zip_code,phone,email,website,install_capabilities,details,consent_at,consent_version) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",(a['id'],'QA-'+a['id'],a['business_name'],a['street_address'],a['city'],a['state'],a['zip_code'],a['phone'],a['email'],a['website'],a['install_capabilities'],Json(a['details']),a['consent_at'],a['consent_version']))
 return a,e

class DatabaseTest(unittest.TestCase):
 def setUp(self):
  with db() as c:
   with c.cursor() as q:q.execute('TRUNCATE applications,installers,directory_review_audit,directory_notifications,directory_action_assignments,directory_automation_cases,directory_automation_reviews,directory_automation_attempts,directory_automation_messages,directory_inquiry_followup CASCADE')
 def test_two_unchanged_holds_escalate_without_mail_and_reply_reopens_once(self):
  import resolution
  a,e=seed();x=make_agent()
  try:
   x.commit_application(a,fingerprint(a),{},decide(a,{},[]))
   def read():return x.query('SELECT * FROM applications WHERE id=%s',(a['id'],))[0]
   row=read()
   x.commit_application(row,fingerprint(row),{},decide(row,{},[]))
   case=x.case('application:'+a['id'])
   self.assertEqual(case['state'],'staff_attention')
   self.assertGreater((case['next_check_at']-resolution.now()).days,5)
   self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE outcome='needs_information'")[0]['n'],1)
   v={'ticket':1234,'comment':543,'at':resolution.now().isoformat()}
   r={**a,'kind':'application'}
   self.assertTrue(resolution.record_reply(x,r,v))
   self.assertFalse(resolution.record_reply(x,r,v))
   self.assertTrue(x.query("SELECT next_check_at<=NOW() due FROM directory_automation_cases WHERE record_id=%s",(a['id'],))[0]['due'])
   self.assertEqual(x.commit_application({**row,'_reply_version':None},fingerprint(row),e,{}),'new_support_reply')
   x.query("UPDATE directory_notifications SET state='not_delivered' WHERE kind='application' AND outcome='received'")
   self.assertEqual(x.commit_application(read(),fingerprint(row),e,{})['status'],'approved')
   case=x.case('application:'+a['id'])
   self.assertEqual(case['zendesk_ticket_id'],1234);self.assertEqual(case['evidence']['reply']['comment'],543)
   self.assertEqual(x.query("SELECT state FROM directory_notifications WHERE outcome='approved'")[0]['state'],'held')
  finally:x.db.close()
 def test_mobile_persists_no_destination_or_quote_eligibility(self):
  from test_resolution import mobile_fixture
  a,_=seed();mobile,e=mobile_fixture();x=make_agent()
  try:
   x.query("UPDATE applications SET street_address='',zip_code='',details=%s WHERE id=%s",(Json(mobile['details']),a['id']))
   a=x.query("SELECT * FROM applications WHERE id=%s",(a['id'],))[0]
   self.assertEqual(x.commit_application(a,fingerprint(a),e,{})['status'],'approved')
   i=x.query("SELECT * FROM installers")[0]
   self.assertEqual(i['shop_type'],'Mobile service area')
   for k in ['lat','lng','street_address','zip_code','routing_email','quote_routing_enabled']:self.assertFalse(i[k])
  finally:x.db.close()
 def test_daily_report_and_missing_watchdog_are_idempotent(self):
  import resolution
  x=make_agent()
  try:
   with patch('resolution.now',return_value=resolution.now().replace(hour=15)):
    for _ in range(2):resolution.summary(x)
   self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE outcome='installer_summary'")[0]['n'],1)
   self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE event_key LIKE 'installer-monitor-gap:%%'")[0]['n'],1)
  finally:x.db.close()
 def test_new_application_precedes_old_retries_and_budget_is_shared(self):
  x=make_agent();x.live=False;x.cfg.update(max_applications_per_run=5,max_ai_reviews_per_day=20);x.report.update(applications=[],claims=[])
  try:
   for n in range(6):
    a,e=seed()
    x.query("INSERT INTO directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,updated_at) VALUES(%s,'application',%s,%s,'QA','needs_information','Retry',NOW()-INTERVAL '1 day',NOW()-INTERVAL '2 days')",('application:'+a['id'],a['id'],ACTOR))
   newest,e=seed()
   with patch('agent.gather',return_value=e):x.applications()
   self.assertEqual(x.report['applications'][0]['reference'],'QA-'+newest['id']);self.assertEqual(len(x.report['applications']),3)
   x.report['applications']=[]
   for n in range(20):x.query('INSERT INTO directory_automation_attempts(application_id) VALUES(%s)',('claim:qa-'+str(n),))
   with patch('agent.gather',side_effect=AssertionError('Daily budget must include ownership research')):x.applications()
   self.assertEqual(x.report['applications'],[])
  finally:x.db.close()
 def test_pausing_during_application_research_stops_commit(self):
  a,e=seed();x=make_agent()
  try:
   x.query("INSERT INTO directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,paused) VALUES(%s,'application',%s,%s,'QA','paused','Manual hold',NOW(),true)",('application:'+a['id'],a['id'],ACTOR))
   self.assertEqual(x.commit_application(a,fingerprint(a),e,decide(a,e,[])),'automation_paused')
   self.assertEqual(x.query('SELECT count(*) n FROM installers')[0]['n'],0)
  finally:x.db.close()
 def test_approval_atomic_and_idempotent(self):
  a,e=seed();x=make_agent();d=decide(a,e,[])
  try:
   result=x.commit_application(a,fingerprint(a),e,d);self.assertEqual(result['status'],'approved')
   self.assertEqual(x.commit_application(a,fingerprint(a),e,d),'changed_during_review')
   rows=x.query('SELECT quote_routing_enabled,public_email_approved,owner_details FROM installers');self.assertEqual(len(rows),1);self.assertFalse(rows[0]['quote_routing_enabled']);self.assertFalse(rows[0]['public_email_approved']);self.assertEqual(rows[0]['owner_details'],{})
   self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE outcome='approved'")[0]['n'],1)
   self.assertEqual(x.query("SELECT count(*) n FROM directory_review_audit WHERE action='approved'")[0]['n'],1)
   self.assertEqual(x.query('SELECT count(*) n FROM directory_owner_grants')[0]['n'],0)
  finally:x.db.close()
 def test_concurrent_approvals_create_one_listing(self):
  a,e=seed();d=decide(a,e,[])
  def run(_):
   x=make_agent()
   try:return x.commit_application(a,fingerprint(a),e,d)
   finally:x.db.close()
  with ThreadPoolExecutor(max_workers=2) as ex:results=list(ex.map(run,range(2)))
  self.assertEqual(sum(isinstance(r,dict) and r['status']=='approved' for r in results),1)
 def test_changed_input_and_human_takeover_stop(self):
  a,e=seed();x=make_agent()
  try:
   x.query("UPDATE applications SET phone='9805558888' WHERE id=%s",(a['id'],));self.assertEqual(x.commit_application(a,fingerprint(a),e,decide(a,e,[])),'changed_during_review')
   x.query('UPDATE applications SET phone=%s WHERE id=%s',(a['phone'],a['id']))
   x.query("INSERT INTO directory_action_assignments(task_key,kind,record_id,actor,note) VALUES(%s,'application',%s,'QA human','Manual review in progress')",('application:'+a['id'],a['id']))
   self.assertEqual(x.commit_application(a,fingerprint(a),e,decide(a,e,[])),'human_took_ownership')
   self.assertEqual(x.query('SELECT count(*) n FROM installers')[0]['n'],0)
  finally:x.db.close()
 def test_second_business_application_closes_as_duplicate(self):
  a,e=seed();x=make_agent()
  try:
   x.commit_application(a,fingerprint(a),e,decide(a,e,[]));b,f=seed()
   result=x.commit_application(b,fingerprint(b),f,decide(b,f,[]));self.assertEqual(result['status'],'rejected')
   self.assertEqual(x.query('SELECT count(*) n FROM installers')[0]['n'],1)
  finally:x.db.close()
 def test_audit_failure_rolls_back_listing_and_notification(self):
  a,e=seed();x=make_agent()
  try:
   x.query("ALTER TABLE directory_review_audit ADD CONSTRAINT qa_force_audit_failure CHECK(actor <> 'Vicrez Installer Agent (AI)')")
   try:
    with self.assertRaises(psycopg2.Error):x.commit_application(a,fingerprint(a),e,decide(a,e,[]))
    self.assertEqual(x.query('SELECT status FROM applications WHERE id=%s',(a['id'],))[0]['status'],'pending')
    self.assertEqual(x.query('SELECT count(*) n FROM installers')[0]['n'],0)
    self.assertEqual(x.query("SELECT count(*) n FROM directory_notifications WHERE outcome='approved'")[0]['n'],0)
   finally:x.query('ALTER TABLE directory_review_audit DROP CONSTRAINT qa_force_audit_failure')
  finally:x.db.close()
 def test_uncertain_message_is_not_retried(self):
  x=make_agent()
  try:
   x.query("INSERT INTO directory_automation_messages(event_key,kind,record_ids,recipient,subject,body,state) VALUES('qa-uncertain','inquiry','[9]','qa@example.test','qa','qa','sending')")
   x.rfq=lambda *a,**k: (_ for _ in ()).throw(AssertionError('Should not send'))
   x.send_message=lambda *a: (_ for _ in ()).throw(AssertionError('Should not send'))
   x.dispatch();self.assertEqual(x.query("SELECT state FROM directory_automation_messages WHERE event_key='qa-uncertain'")[0]['state'],'uncertain')
  finally:x.db.close()
 def test_customer_withdrawal_cancels_pending_message(self):
  x=make_agent()
  try:
   x.query("INSERT INTO directory_automation_messages(event_key,kind,record_ids,recipient,subject,body) VALUES('qa-withdrawn','inquiry','[9]','qa@example.test','qa','qa')")
   x.rfq=lambda *a,**k:{'requests':[{'email':'qa@example.test','customer_action':{'state':'withdrawn'}}]}
   x.send_message=lambda *a: (_ for _ in ()).throw(AssertionError('Should not send'))
   x.dispatch();self.assertEqual(x.query("SELECT state FROM directory_automation_messages WHERE event_key='qa-withdrawn'")[0]['state'],'cancelled')
  finally:x.db.close()

 def test_staff_note_and_deadline_survive_rechecks_and_outage_without_repeated_mail(self):
  a,e=seed();x=make_agent();key='application:'+a['id']
  x.cfg.update(max_applications_per_run=2,max_ai_reviews_per_day=20)
  x.report.update(applications=[])
  def read():return x.query("select * from applications where id=%s",(a['id'],))[0]
  def assignment():return x.query("select * from directory_action_assignments where task_key=%s",(key,))[0]
  try:
   for _ in range(2):
    row=read();x.commit_application(row,fingerprint(row),{}, {})
   review={'summary':'Private case detail. Verify the rear unit.','fingerprint':fingerprint(read())}
   deadline=assignment()['due_at']
   x.query("update directory_automation_cases set evidence=evidence||%s where task_key=%s",(Json({'independent_review':review}),key))
   row=read();x.commit_application(row,fingerprint(row),{}, {})
   self.assertIn(review['summary'],x.case(key)['next_step'])
   self.assertEqual(assignment()['due_at'],deadline)
   self.assertNotIn(review['summary'],read()['public_message'])
   self.assertIn(review['summary'],assignment()['note'])
   x.query("update directory_automation_cases set next_check_at=now()-interval '1 hour' where task_key=%s",(key,))
   with patch('agent.gather',side_effect=agent.EvidenceUnavailable('qa')):x.applications()
   self.assertEqual(len(x.report['errors']),1)
   z=x.case(key)
   self.assertIn('research_failure',z['evidence'])
   self.assertEqual(z['state'],'staff_attention')
   self.assertIn(review['summary'],z['next_step'])
   self.assertEqual(assignment()['due_at'],deadline)
   self.assertEqual(assignment()['workflow'],'open')
   self.assertEqual(x.query("select count(*) n from directory_notifications where outcome='needs_information'")[0]['n'],1)
   x.query("update applications set details=details||%s where id=%s",(Json({'applicant_update':{'submitted_at':'2026-12-20T06:30:00Z'}}),a['id']))
   row=read();x.commit_application(row,fingerprint(row),{}, {})
   self.assertNotIn('independent_review',x.case(key)['evidence'])
   self.assertNotIn(review['summary'],assignment()['note'])
  finally:x.db.close()

 def test_new_and_updated_applications_precede_old_retries(self):
  import resolution
  x=make_agent();x.cfg.update(max_applications_per_run=2,max_ai_reviews_per_day=20);x.report.update(applications=[])
  try:
   rows=[]
   for j in range(3):
    a,_=seed();a['business_name']='Studio '+str(j)
    x.query("update applications set business_name=%s where id=%s",(a['business_name'],a['id']))
    x.commit_application(a,fingerprint(a),{}, {})
    rows.append(a)
   old,reply,update=rows
   x.query("update directory_automation_cases set next_check_at=now()-interval '2 days' where record_id=%s",(old['id'],))
   self.assertTrue(resolution.record_reply(x,{**reply,'kind':'application'},{'ticket':23,'comment':94,'at':resolution.now().isoformat()}))
   x.query("update applications set details=details||%s where id=%s",(Json({'applicant_update':{'submitted_at':'2026-12-20T06:30:00Z'}}),update['id']))
   new,_=seed()
   with patch('agent.gather',return_value={}):
    for a in [new,reply,update]:
     x.applications()
     self.assertEqual(x.report['applications'][-1]['reference'],'QA-'+a['id'])
    z=x.case('application:'+reply['id'])
    self.assertEqual(z['evidence']['checked_reply'],94)
    self.assertEqual(x.case('application:'+update['id'])['evidence']['checked_update'],'2026-12-20T06:30:00Z')
    x.query("update directory_automation_cases set next_check_at=now()-interval '1 day' where record_id=any(%s)",([reply['id'],update['id']],))
    x.applications()
    self.assertEqual(x.report['applications'][-1]['reference'],'QA-'+old['id'])
  finally:x.db.close()

 def cycle(self):
  import followups
  a,e=seed();x=make_agent();self.addCleanup(x.db.close)
  x.cfg['contact_health_sendgrid_key']='qa'
  x.commit_application(a,fingerprint(a),{}, {})
  x.query("update directory_notifications set state='delivered',delivered_at=now()-interval '1 minute' where kind='application'")
  x.zd=lambda *args,**kw: type('Reply',(),{'status_code':200,'json':lambda s:{'results':[]}})()
  now=x.query("select now() t")[0]['t']
  def at(day):
   from datetime import timedelta
   with patch('followups.now',return_value=now+timedelta(days=day)),patch('followups.contact_health.suppression_snapshot',return_value=({a['email']:[]},[])):
    return followups.run(x)
  def deliver(which,day):
   from datetime import timedelta
   x.query("update directory_notifications set state='delivered',delivered_at=%s where outcome=%s",(now+timedelta(days=day),which))
  return a,x,at,deliver
 def test_cycle_starts_today_uses_confirmed_delivery_and_expires_once(self):
  a,x,at,deliver=self.cycle()
  x.query("update directory_notifications set delivered_at=now()-interval '85 days'")
  self.assertEqual(at(0)['completed'],1)
  self.assertEqual(at(2)['due'],0)
  self.assertEqual(at(3)['completed'],1)
  self.assertEqual(at(3)['due'],0)
  self.assertEqual(at(8)['due'],0)
  deliver('application_reminder',7)
  self.assertEqual(at(8)['due'],0)
  self.assertEqual(at(10)['completed'],1)
  self.assertEqual(at(14)['due'],0)
  deliver('application_final',10)
  self.assertEqual(at(16)['due'],0)
  self.assertEqual(at(17)['completed'],1)
  self.assertEqual(at(26)['due'],0)
  self.assertEqual(x.query("select status from applications")[0]['status'],'expired')
  self.assertTrue(x.case('application:'+a['id'])['paused'])
  self.assertEqual(x.query("select count(*) n from directory_notifications where state='pending'")[0]['n'],0)
  self.assertEqual(x.query("select count(*) n from directory_review_audit where action like 'followup_%%'")[0]['n'],4)
  self.assertFalse(x.query("select id from installers"))
 def test_delivery_failure_suppression_staff_change_and_answer_all_stop_cycle(self):
  a,x,at,_=self.cycle()
  import followups
  self.assertEqual(at(0)['completed'],1)
  with patch("followups.contact_health.suppression_snapshot",return_value=({a['email']:['bounce']},[])),patch('followups.now',return_value=followups.now()+__import__('datetime').timedelta(days=4)):
   self.assertEqual(followups.run(x)['blocked'],1)
  for sql,undo in [
    ("update directory_notifications set state='not_delivered' where outcome='received'","update directory_notifications set state='delivered'"),
    ("update directory_automation_cases set paused=true","update directory_automation_cases set paused=false"),
    ("update directory_action_assignments set actor='human'","update directory_action_assignments set actor='Vicrez Installer Agent (AI)'"),
    ("update directory_automation_cases set zendesk_ticket_id=55","update directory_automation_cases set zendesk_ticket_id=null"),
    ("update applications set phone='0000000000'","update applications set phone='980-555-1234'"),
    ("update applications set details=details||'{\"applicant_update\":{}}'","update applications set details=details-'applicant_update'")]:
   x.query(sql);self.assertEqual(at(4)['due'],0);x.query(undo)
  self.assertEqual(at(4)['completed'],1)
  import resolution
  self.assertTrue(resolution.record_reply(x,{**a,'kind':'application','ref':'APP-100099'},{'ticket':7,'comment':5,'at':resolution.now().isoformat()}))
  self.assertEqual(at(30)['due'],0)
  self.assertEqual(x.query("select state from directory_notifications where outcome='application_reminder'")[0]['state'],'expired')
 def test_staff_unchanged_checks_leave_capacity_for_fresh_work(self):
  a,_=seed();x=make_agent();self.addCleanup(x.db.close)
  x.cfg.update(max_applications_per_run=5,max_ai_reviews_per_day=20);x.report.update(applications=[])
  x.commit_application(a,fingerprint(a),{}, {})
  x.query("update directory_automation_cases set next_check_at=now()-interval '1 hour'")
  x.query("insert into directory_automation_attempts(application_id) select 'q'||s from generate_series(1,16) s")
  with patch('agent.gather',side_effect=AssertionError('no retries')) as p:x.applications();p.assert_not_called()
  x.query("update applications set details=details||'{\"applicant_update\":{\"submitted_at\":\"new\"}}'")
  with patch('agent.gather',return_value={}) as p:x.applications();p.assert_called_once()
  self.assertFalse(x.report['errors'])
if __name__=='__main__':unittest.main()
