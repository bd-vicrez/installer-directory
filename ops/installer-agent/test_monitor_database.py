import unittest
from unittest.mock import Mock
import test_database, test_claim_database
from test_monitor import request
import handoff as h, business_sources as b
from psycopg2.extras import Json

class HandoffDB(unittest.TestCase):
    setUp=test_database.DatabaseTest.setUp
    def scenario(self,age=49):
        a=test_database.make_agent()
        self.addCleanup(a.db.close)
        r=request(age=age)
        a.rfq=Mock(return_value=dict(recipient='shop@example.test',customer_email=r['email'],reference='VZ-43',submission_id=43))
        note='VZ-43: '+h.UNCONFIRMED
        a.query("INSERT INTO directory_inquiry_followup(submission_id,state,note,actor,public_message) VALUES(43,'new',%s,%s,%s)",(note,h.MONITOR,h.UNKNOWN))
        a.query("INSERT INTO directory_action_assignments(task_key,kind,record_id,due_at,workflow,note,actor) VALUES('inquiry:43','inquiry','43',now(),'open',%s,%s)",(note,h.MONITOR))
        a.query("""INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome)
            VALUES('quote-delivery:43:delivery_unconfirmed:qa','staff','43','qa@example.test','VZ-43','staff_alert')""")
        return a,r

    def test_reminder_once_and_skip_other_outreach(self):
        a,r=self.scenario(40)
        self.assertEqual(h.reconcile(a,[r],True),{'43':'monitoring'})
        r=request()
        for _ in range(2):h.reconcile(a,[r],True)
        self.assertEqual(a.query('SELECT count(*) n FROM directory_notifications WHERE kind=\'inquiry-reminder\'')[0]['n'],1)
        self.assertEqual(a.case('inquiry:43')['evidence']['reason'],'reminded')
        a.current_requests=lambda:([r],True)
        a.inquiries()
        self.assertFalse(a.query('SELECT 1 FROM directory_automation_messages'))

    def test_delayed_confirmation_reconciles_without_sending(self):
        a,r=self.scenario()
        r['deliveries'][0]['provider_delivery']['state']='unconfirmed'
        self.assertEqual(h.reconcile(a,[r],True),{'43':'delivery_review'})
        self.assertEqual(h.reconcile(a,[r],True),{'43':'unchanged'})
        self.assertEqual(h.reconcile(a,[request()],True),{'43':'check_direct'})
        self.assertFalse(a.query("SELECT 1 FROM directory_notifications WHERE kind='inquiry-reminder'"))

    def test_system_reconciliation_pair_but_no_other_task_history(self):
        a,r=self.scenario(123)
        note='VZ-43 delivery confirmed by the email provider at 2026-12-04 15:08:28 UTC. No shop response is recorded in the directory. Check for a direct conversation before following up. Do not resend the original inquiry.'
        a.query("UPDATE directory_inquiry_followup SET note=%s,public_message='' WHERE submission_id=43",(note,))
        a.query("UPDATE directory_action_assignments SET note=%s,version=2 WHERE task_key='inquiry:43'",(note,))
        for kind,key in [('inquiry','43'),('action-task','inquiry:43')]:
            a.query("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note)
                VALUES(%s,%s,'Directory delivery review dc19fb5','provider_delivery_reconciled',%s)""",(kind,key,note))
        self.assertEqual(h.reconcile(a,[r],True),{'43':'check_direct'})
        self.assertFalse(a.query("SELECT 1 FROM directory_notifications WHERE kind='inquiry-reminder'"))

    def test_human_audit_always_wins(self):
        a,r=self.scenario()
        a.query("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note)
          VALUES('action-task','inquiry:43','staff','provider_delivery_reconciled','Private review')""")
        self.assertEqual(h.reconcile(a,[r],True),{'43':'untouched'})

    def test_overdue_held(self):
        a,r=self.scenario(123)
        self.assertEqual(h.reconcile(a,[r],True),{'43':'check_direct'})
        self.assertTrue(a.case('inquiry:43')['paused'])
        self.assertFalse(a.query("SELECT 1 FROM directory_notifications WHERE kind='inquiry-reminder'"))
        self.assertEqual(h.reconcile(a,[r],True),{})

    def test_monitor_does_not_take_over_human_work(self):
        a,r=self.scenario()
        a.query("UPDATE directory_action_assignments SET note='Reviewer changed this' WHERE task_key='inquiry:43'")
        self.assertEqual(h.reconcile(a,[r],True),{'43':'untouched'})
        self.assertFalse(a.query("SELECT 1 FROM directory_notifications WHERE kind='inquiry-reminder'"))

    def test_holds_and_overlaps(self):
        a,r=self.scenario()
        self.assertEqual(h.reconcile(a,[r,request(44)],True),{'43':'overlap'})
        self.assertFalse(a.rfq.called)
        self.assertFalse(a.query("SELECT 1 FROM directory_notifications WHERE kind='inquiry-reminder'"))

    def test_business_check_is_audit_only(self):
        x=test_database.make_agent()
        self.addCleanup(x.db.close)
        add,grant,e=test_claim_database.ClaimDatabaseTest().owner_fixture(x)
        cid=add()
        messages=x.query("SELECT id,state FROM directory_notifications ORDER BY id")
        x.query("""INSERT INTO directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,paused)
          VALUES(%s,'claim',%s,%s,'QA','staff_attention','existing note',now()-interval '1 day',true)""",('claim:'+cid,cid,h.ACTOR))
        r=x.query(b.CLAIMS)[0]
        r['proof']=dict(b.evaluate(r,[],[]),binding=b.binding(r))
        self.assertEqual(b.save_claim(x,r),'escalated')
        self.assertEqual(b.save_claim(x,r),'changed')
        self.assertEqual(x.case('claim:'+cid)['next_step'],'existing note')
        self.assertEqual(x.query("SELECT count(*) n FROM directory_review_audit WHERE kind='claim'")[0]['n'],2)
        self.assertEqual(x.query("SELECT id,state FROM directory_notifications ORDER BY id"),messages)
        b.publish(x,[],[])
        self.assertEqual(x.query(b.CONTACTS),[])
