import unittest
from unittest.mock import patch
from datetime import datetime,timezone
import resolution,followups
from test_rules import fixture

class FollowupTests(unittest.TestCase):
 def test_social_profile_sends_to_staff_without_exposing_private_info(self):
  a,_=fixture();a['website']='https://www.instagram.com/some-shop/'
  self.assertTrue(followups.social(a))
  msg=followups.guidance(a,{'missing':['services_on_website']})
  self.assertIn('profile',msg)
  self.assertIn('vehicle wraps',msg)
  self.assertNotIn(a['email'],msg)
  self.assertFalse(followups.social({**a,'website':'https://instagram.com.unrelated.test/'}))
 def test_legacy_uuid_never_matches_a_different_record(self):
  a={'kind':'application','id':'12345678-a001-4a00-b000-123456789012','ref':'APP-100003'}
  old='APP-'+a['id'].upper()
  for text in [old,'APP-100003',old+' APP-100003']:
   self.assertTrue(resolution.reference_match(a,set(resolution.REF.findall(text))))
  for text in ['', 'APP-100004',old+' APP-100004',old+' CLM-12345678',old[:-1]+'5']:
   self.assertFalse(resolution.reference_match(a,set(resolution.REF.findall(text))))
 def test_unmatched_mail_and_incomplete_support_data_block_followup(self):
  from types import SimpleNamespace
  a={'email':'shop@example.test','delivered':datetime.now(timezone.utc)}
  for page in [{'results':[],'next_page':'more'}, {'results':[{'recipient':resolution.SUPPORT,'updated_at':'2099-01-01T00:00:00Z'}]}]:
   self.assertFalse(followups.support_clear(SimpleNamespace(zd=lambda *args,**kw:SimpleNamespace(status_code=200,json=lambda:page)),a))
  with self.assertRaises(RuntimeError):
   followups.support_clear(SimpleNamespace(zd=lambda *args,**kw:SimpleNamespace(status_code=503)),a)
