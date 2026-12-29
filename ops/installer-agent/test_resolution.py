import copy,unittest
from unittest.mock import patch
import rules,resolution
from test_rules import fixture
from datetime import datetime,timezone,timedelta

def mobile_fixture():
 a,e=fixture()
 a.update(street_address='',zip_code='',details={'mobile_service':True})
 e['place'].update(pureServiceAreaBusiness=True,formattedAddress='')
 e.pop('location')
 text='Example Wrap Studio. Mobile installation available in Charlotte, NC. Phone (980) 555-1234. We install commercial vehicle wraps.'
 e['pages'][0]['text']=text
 e['ai']['evidence'][0]['quote']='Mobile installation available in Charlotte, NC.'
 return a,e

class ResolutionTests(unittest.TestCase):
 def test_mobile_requires_consent_maps_city_and_public_mobile_service(self):
  a,e=mobile_fixture();self.assertEqual(rules.decide(a,e,[])['status'],'approved')
  for key in ['mobile_service','street_address','zip_code','city','pure','phone','text','ai']:
   a,e=mobile_fixture()
   if key=='mobile_service':a['details'].clear()
   elif key in ('street_address','zip_code','city','phone'):a[key]='99999'
   elif key=='pure':e['place']['pureServiceAreaBusiness']=False
   elif key=='text':e['pages'][0]['text']=e['pages'][0]['text'].replace('Charlotte','Durham')
   else:e['ai']['safe_public_address']=False
   with self.subTest(key=key):self.assertEqual(rules.decide(a,e,[])['status'],'needs_information')
 def test_never_publish_unverified_categories(self):
  a,e=fixture();a['install_capabilities']+=['ppf','wheels-tires']
  e['pages'][0]['text']+=' We detail wheels and tires and sell window film.'
  e['ai']['supported_services']+=['wheels-tires']
  d=rules.decide(a,e,[])
  self.assertEqual(d['approved_capabilities'],['vinyl-wrap'])
  self.assertEqual(d['held_capabilities'],['ppf','wheels-tires'])
  e['ai']['contradictions']=['Phone belongs to someone else']
  self.assertEqual(rules.decide(a,e,[])['approved_capabilities'],[])
 def test_name_address_and_duplicate_edges(self):
  a,e=fixture();a['street_address']='123 County Road 2, Suite 509'
  self.assertTrue(rules.same_name('StudioWraps & Film LLC','Studio Wraps and Film'))
  self.assertFalse(rules.same_name('Super Wrap','Super Wrap East'))
  for addr,ok in [('123 Co Rd 2 #509, Charlotte, NC 28217',True),('123 Co Rd 2 #509, Charlotte, NC',False),('1123 Co Rd 2 #509, Charlotte, NC 28217',False),('123 Co Rd 2 #501, Charlotte, NC 28217',False),('123 Co Rd 2 #509, Charlotte, NC 28218',False)]:
   self.assertEqual(rules.address_on_page(a,addr),ok)
  self.assertTrue(rules.address_on_page(a,'123 Co Rd 2 #509 Charlotte NC',official=True))
  self.assertFalse(rules.address_on_page(a,'123 Co Rd 2 #509 Charlotte NC 28210',official=True))
  b={**a,'city':'Durham','street_address':'40 Paper Lane'}
  self.assertFalse(rules.exact_duplicate(a,b))
  b.update(phone='9845550101',website='https://unrelated.test/')
  self.assertEqual(resolution.duplicate_candidates(a,[b]),[])
  b={**a,'street_address':'123 Co Rd 2 #509','business_name':'Example Wrap Studio, Charlotte | PPF, Tinting & Wraps'}
  self.assertTrue(rules.exact_duplicate(a,b))
 def test_rear_entrance_must_appear_in_places_and_on_site(self):
  a,e=fixture();a['street_address']+=' Rear'
  self.assertEqual(rules.decide(a,e,[])['status'],'needs_information')
  e['place']['formattedAddress']='123 Main Rd REAR, Charlotte, NC 28217'
  e['pages'][0]['text']=e['pages'][0]['text'].replace('Road,','Road REAR,')
  e['ai']['evidence'][0]['quote']='Example Wrap Studio. Visit 123 Main Road REAR'
  self.assertEqual(rules.decide(a,e,[])['status'],'approved')
 def test_one_form_per_business_without_combining_authority(self):
  a,e=fixture();a.update(submitted_at=resolution.now())
  b={**a,'id':'new','email':'other@shop.test','submitted_at':a['submitted_at']+timedelta(hours=1)}
  self.assertTrue(resolution.related(a,b))
  self.assertEqual(resolution.evaluate(a,e,[],[b])['reason'],'related_application')
  self.assertEqual(resolution.evaluate(b,e,[],[a])['status'],'approved')
 def test_out_of_scope_must_have_positive_evidence(self):
  a,e=fixture();a['install_capabilities']=['other'];e['place']={};e['location']={}
  e['ai']['identity_supported']=False
  e['pages'][0]['text']='Example Wrap Studio. Online assessment platform for universities.'
  self.assertEqual(rules.decide(a,e,[])['status'],'needs_information')
  e['pages'].append({'url':a['website']+'about','text':'University exam management software'})
  self.assertEqual(rules.decide(a,e,[])['reason'],'outside_installer_scope')
  e['pages'][0]['text']+=' Vehicle wraps.'
  self.assertEqual(rules.decide(a,e,[])['status'],'needs_information')
  self.assertEqual(rules.decide(a,{},[])['status'],'needs_information')
 def test_service_crawl_prioritizes_requested_same_site_pages(self):
  def fake(url,h):return {'url':url,'text':'Shop','links':['/about','/account','/locations','/services','/tires','/performance','/tires#block','https://evil.test/tires']}
  with patch('rules.fetch_page',side_effect=fake):
   pages=rules.collect_pages('https://shop.test/',None,['performance','wheels-tires'])
   self.assertEqual([p['url'] for p in pages][1:3],['https://shop.test/tires','https://shop.test/performance'])
   self.assertLessEqual(len(pages),4)
 def test_b2b_only_ties_exact_public_sender_and_reference(self):
  r={'ref':'APP-100001','kind':'application','submitted_at':'2026-11-01T15:10:00Z','email':'a@shop.test','website':'https://shop.test'}
  t={'id':4,'subject':'APP-100001','recipient':resolution.SUPPORT,'via':{'channel':'email'},'requester_id':9}
  u={'id':9,'email':'A@SHOP.TEST','role':'end-user'}
  x={'id':14,'created_at':'2026-11-10T01:23:00Z','public':True,'author_id':9,'plain_body':'See https://shop.test/tires and https://outside.test/wraps','via':{'channel':'email'}}
  proof=resolution.matched_reply(r,t,u,[x])
  self.assertEqual(proof['service_page'],'https://shop.test/tires')
  for obj,changes in [(t,{'recipient':'other@vicrez.com'}),(u,{'email':'b@shop.test'}),(u,{'suspended':True}),(x,{'public':False}),(x,{'author_id':3}),(x,{'plain_body':'APP-100002'}),(x,{'created_at':'2025-01-01T00:00:00Z'})]:
   with patch.dict(obj,changes):self.assertIsNone(resolution.matched_reply(r,t,u,[x]))
  x['plain_body']='https://evil.test/tires https://shop.test/services?token=foo https://shop.test/admin/tires'
  self.assertNotIn('service_page',resolution.matched_reply(r,t,u,[x]))
 def test_web_followup_requires_claim_in_ticket_and_latest_public_requester_email(self):
  r={'ref':'CLM-ABCD1234','kind':'claim','submitted_at':'2026-11-01T15:10:00Z','email':'a@shop.test'}
  t={'id':4,'description':'Follow-up for clm-abcd1234','recipient':resolution.SUPPORT,'via':{'channel':'web'},'requester_id':9}
  u={'id':9,'email':'A@SHOP.TEST','role':'end-user'}
  x={'id':14,'created_at':'2026-11-10T01:23:00Z','public':True,'author_id':9,'plain_body':'Update CLM-ABCD1234 https://shop.test/wraps','via':{'channel':'email'}}
  self.assertEqual(resolution.matched_reply(r,t,u,[x]),{'ticket':4,'comment':14,'at':x['created_at']})
  for obj,changes in [(t,{'recipient':'other@vicrez.com'}),(t,{'via':{'channel':'api'}}),(t,{'description':''}),
    (t,{'subject':'APP-100001'}),(u,{'email':'other@shop.test'}),(u,{'suspended':True}),
    (x,{'via':{'channel':'web'}}),(x,{'public':False}),(x,{'author_id':3}),(x,{'created_at':'2025-01-01T00:00:00Z'}),
    (x,{'plain_body':'Any update?'}),(x,{'plain_body':'CLM-ABCD1234 CLM-ABCD9999'})]:
   with self.subTest(changes=changes),patch.dict(obj,changes):
    self.assertIsNone(resolution.matched_reply(r,t,u,[x]))
  self.assertIsNone(resolution.matched_reply(r,t,u,[{**x,'id':15,'plain_body':'No reference'},x]))
  self.assertIsNone(resolution.matched_reply({**r,'ref':'APP-100001','kind':'application'},
    {**t,'description':'APP-100001'},u,[{**x,'plain_body':'APP-100001'}]))
  self.assertIsNotNone(resolution.matched_reply(r,{**t,'via':{'channel':'email'}},u,[{**x,'plain_body':'Any update?'}]))
