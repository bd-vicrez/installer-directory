"""Only run with the disposable local installer QA database."""
import unittest,uuid
from unittest.mock import Mock,patch
import claims,resolution,rules,test_database

class ClaimReplyDatabaseTest(unittest.TestCase):
 setUp=test_database.DatabaseTest.setUp
 def test_claim_web_followup_links_once_without_waking_hold_or_replacing_proof(self):
  a,e=test_database.seed();x=test_database.make_agent()
  self.addCleanup(x.db.close)
  shop=x.commit_application(a,rules.fingerprint(a),e,rules.decide(a,e,[]))['installer_id']
  for held in (True,False):
   cid=str(uuid.uuid4());key='claim:'+cid;ref='CLM-'+cid[:8].upper()
   x.query("""INSERT INTO directory_claims(id,request_id,payload_hash,installer_id,name,email,relationship,correction,consent_version)
    VALUES(%s,%s,'qa',%s,'QA owner',%s,'owner','Correct listing','listing-claim-v1')""",(cid,cid,shop,a['email']))
   c=x.query(claims.SELECT+' WHERE c.id=%s',(cid,))[0]
   ev={} if held else e
   state=claims.commit(x,c,ev,claims.decide(c,ev))
   self.assertEqual(state,'staff_attention' if held else 'awaiting_business_confirmation')
   before=x.case(key)
   ticket={'id':4,'requester_id':9,'description':ref,'recipient':resolution.SUPPORT,'via':{'channel':'web'}}
   user={'id':9,'email':a['email'],'role':'end-user'}
   reply={'id':14,'author_id':9,'via':{'channel':'email'},'plain_body':ref,'public':True,'created_at':resolution.now().isoformat()}
   def fake(method,path,**kwargs):
    self.assertEqual(method,'GET')
    res=Mock(status_code=200)
    res.json.return_value={'tickets/4.json':{'ticket':ticket},'users/9.json':{'user':user},'tickets/4/comments.json':{'comments':[reply]}}[path]
    return res
   def untouched():
    return [x.query('SELECT * FROM '+table+' ORDER BY id') for table in
      ('directory_claims','directory_claim_verifications','directory_notifications','directory_owner_grants')]
   snapshot=untouched()
   with patch.object(x,'zd',side_effect=fake):
    self.assertEqual(resolution.sync(x,seed=[4]),{'matches':1,'linked':1,'references':[ref]})
    self.assertEqual(resolution.sync(x,seed=[4])['linked'],0)
    x.query("UPDATE directory_action_assignments SET actor='Staff' WHERE task_key=%s",(key,))
    reply['id']+=1
    self.assertEqual(resolution.sync(x,seed=[4])['linked'],0)
   after=x.case(key)
   self.assertEqual(after['evidence']['reply'],{'ticket':4,'comment':14,'at':reply['created_at']})
   for field in ('paused','next_check_at','state','fingerprint'):
    self.assertEqual(after[field],before[field])
   if not held:self.assertIn('Await private business contact confirmation',after['next_step'])
   self.assertEqual(untouched(),snapshot)
