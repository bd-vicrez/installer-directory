from datetime import datetime, timezone, timedelta
from unittest import TestCase
import handoff as h, business_sources as b, map_recovery as m

def request(sid=43,age=49):
    t=datetime.now(timezone.utc)
    at=(t-timedelta(hours=age)).isoformat()
    return dict(service='ppf',vehicle_year=2022,vehicle_make='QA',vehicle_model='Test',submission_id=sid,created_at=at,email='person@example.test',intake_review=dict(state='verified'),
        customer_action=dict(state='open'),routing_state='matched',deliveries=[dict(state='accepted',accepted_at=at,job_id='job'+str(sid),
        provider_delivery=dict(state='delivered'),response_link_expires_at=t.timestamp()+3600,unanswered_over_48h=age>=48)])

class Monitor(TestCase):
    def test_guardrails(self):
        for age,state in [(24,'monitoring'),(49,'eligible'),(73,'check_direct')]:
            r=request(age=age)
            self.assertEqual(h.assessment(r,[r],True,datetime.now(timezone.utc))[0],state)
            self.assertEqual(h.assessment(r,[r],False,datetime.now(timezone.utc))[0],'blocked')
        r=request()
        self.assertEqual(h.assessment(r,[r,request(44)],True,datetime.now(timezone.utc))[0],'overlap')
        r['deliveries'][0]['response_state']='declined'
        self.assertEqual(h.assessment(r,[r],True,datetime.now(timezone.utc))[0],'responded')
        r['deliveries'].append(dict(state='accepted',provider_delivery=dict(state='ambiguous')))
        self.assertEqual(h.assessment(r,[r],True,datetime.now(timezone.utc))[0],'delivery_review')
        r['customer_action']['state']='withdrawn'
        self.assertEqual(h.assessment(r,[r],True,datetime.now(timezone.utc))[0],'blocked')

    def test_location_and_sources(self):
        row=dict(business_name='QA Wraps',street_address='1 First Ave #2',city='Dallas',state='TX',zip_code='75201',
                 phone='2145551234',website='https://qa.test')
        p=dict(id='test',displayName=dict(text='QA Wraps'),businessStatus='OPERATIONAL',nationalPhoneNumber='2145551234',
            websiteUri='https://qa.test',formattedAddress='1 First Ave #2, Dallas, TX 75201, USA',
            location=dict(latitude=32.78,longitude=-96.8),types=['car_repair'])
        pages=[dict(url=row['website'],text='(214) 555-1234 info@qa.test',links=[],sha256='a'*64)]
        self.assertEqual(m.point(row,[p],'now')[0],'verified')
        for invalid in [dict(pureServiceAreaBusiness=True),dict(nationalPhoneNumber='2145559999'),dict(businessStatus='CLOSED'),
                        dict(formattedAddress='1 First Ave #3, Dallas, TX 75201'),dict(types=['apartment_building']),dict(location={})]:
            self.assertIsNone(m.point(row,[dict(p,**invalid)],'now')[1])
        for field in [dict(held=True),dict(zip_code='00000'),dict(business_name='Mobile shop'),dict(owner_details={'mobile_service':True})]:
            self.assertTrue(m.guard(dict(row,**field)))
        self.assertFalse(b.evaluate(row,[p,p],pages)['ready'])
        self.assertFalse(b.evaluate(row,[p],[])['ready'])
        self.assertFalse(b.evaluate(row,[p],[dict(pages[0],url='https://foreign.test')])['ready'])
        self.assertTrue(b.evaluate(row,[p],pages)['ready'])
        self.assertEqual(b.evaluate(row,[p],pages)['candidate'],'info@qa.test')
        self.assertIsNone(b.mailbox(pages+[dict(pages[0],text='sales@qa.test')],'qa.test'))
        self.assertIsNone(b.mailbox([dict(pages[0],text='owner@gmail.com other@agency.test')],'qa.test'))
