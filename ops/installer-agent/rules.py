"""Evidence gates; external page/applicant text never becomes an instruction."""
import hashlib, http.client, ipaddress, json, re, socket, ssl
from datetime import datetime, timezone
from html.parser import HTMLParser
from urllib.parse import urlsplit, urlunsplit, urljoin

ACTOR = 'Vicrez Installer Agent (AI)'
POLICY = 'installer-review-v3'
APP_FIELDS = ('id','business_name','street_address','city','state','zip_code','phone',
              'email','website','install_capabilities','details','consent_at','consent_version')
BLOCKED_HOSTS = {'localhost','example.com','example.org','example.net','vicrez.com',
                'google.com','facebook.com','instagram.com','yelp.com','zendesk.com',
                'wixsite.com','wordpress.com','godaddysites.com'}
SERVICES = {
 'vinyl-wrap': r'\b(?:vehicle|car|auto|commercial|color.change|fleet|vinyl)\s+(?:vinyl\s+)?wrap',
 'ppf': r'\b(?:ppf|paint protection film|clear bra)\b',
 'window-tint': r'\b(?:window tint|automotive tint|ceramic tint)',
 'body-kits': r'\b(?:body kits?|widebody|body panel|bumper installation)\b',
 'wheels-tires': r'\b(?:tires? (?:mounting|mount and balance)|mounting (?:and balancing )?tires|wheel installation|tire installation|mount and balance)\b',
 'paint-bodywork': r'\b(?:collision repair|auto body repair|bodywork|automotive paint|auto painting|paintless dent repair|paintless dent removal)\b',
 'performance': r'\b(?:performance (?:upgrades|modifications|tuning|parts|installation)|ecu tuning|engine tuning|dyno tuning|turbo(?:charger)? installation|supercharger installation|exhaust installation|suspension upgrades)\b',
 'other': r'\b(?:detailing|automotive|vehicle|car|truck|window tint)\b',
}
def norm(v): return ' '.join(re.findall(r'[a-z0-9]+',str(v or '').lower()))
def phone(v):
 n=re.sub(r'\D','',str(v or ''))
 return n[-10:] if len(n)==10 or (len(n)==11 and n.startswith('1')) else ''
def host(url):
 try:return (urlsplit(url).hostname or '').lower().removeprefix('www.')
 except ValueError:return ''
def fingerprint(app):
 data={k:app.get(k) for k in APP_FIELDS}
 if data.get('consent_at'):data['consent_at']=utc(data['consent_at']).isoformat(timespec='milliseconds')
 return hashlib.sha256(json.dumps(data,sort_keys=True,default=str).encode()).hexdigest()
def utc(v):
 if isinstance(v,datetime):return v.replace(tzinfo=timezone.utc) if not v.tzinfo else v
 return datetime.fromisoformat(str(v).replace('Z','+00:00')).replace(tzinfo=timezone.utc) if '+' not in str(v) else datetime.fromisoformat(str(v))
def address_words(v):
 aliases={'street':'st','road':'rd','drive':'dr','avenue':'ave','lane':'ln','boulevard':'blvd','way':'way',
          'north':'n','south':'s','east':'e','west':'w','court':'ct','highway':'hwy','place':'pl','county':'co','suite':'unit','ste':'unit'}
 return ' '.join(aliases.get(t,t) for t in norm(v).split())
def street_base(v):return re.split(r'\b(?:suite|ste|unit|apt|apartment)\b|#',v,flags=re.I)[0].strip()
def name_key(x):
 return ''.join(v for v in norm(str(x or '').replace('&',' and ')).split() if v not in ['llc','inc','incorporated','ltd','the'])
def same_name(a,b):
 return bool(name_key(a)) and name_key(a)==name_key(b)
def company_labels(x):
 # Only remove a clearly separated service description, never arbitrary prefixes.
 full=str(x or '')
 base=re.split(r'\s+[-|–]\s+|,\s+',full,1)[0]
 labels={name_key(full)}
 if len(name_key(base))>=6 and re.search(r'\b(wraps?|signs?|ppf|tinting|graphics|detailing)\b',full[len(base):],re.I):
  labels.add(name_key(base))
 return labels-{''}
def street_key(app):
 value=str(app.get('street_address') or '')
 value=re.split(r',\s*'+re.escape(str(app.get('city') or ''))+r'\b',value,flags=re.I)[0]
 return address_words(value.replace('#',' unit '))
def address_on_page(app,text,official=False,geocode=False):
 # Compare whole tokens and keep suite numbers. A street on one page and
 # a postal code in an unrelated footer are not evidence of a location.
 street=street_key(app)
 if not street or not re.match(r'^\d',street):return False
 # The geocoder may omit a rear entrance, but the shop and Places must each publish it.
 rear=geocode and street.endswith(' rear')
 if rear:street=street[:-5]
 n=address_words(str(text or '').replace('#',' unit '))
 city=address_words(app.get('city'));state=norm(app.get('state'));zipcode=str(app.get('zip_code') or '')[:5]
 if not re.fullmatch(r'(?!00000)\d{5}',zipcode):return False
 for m in re.finditer(r'\b'+re.escape(street)+r'\b',n):
  rest=n[m.end():m.end()+85].strip()
  if rear and rest.startswith('rear '):rest=rest[5:]
  if re.match(r'unit\b',rest):continue
  if re.match(re.escape(city+' '+state+' '+zipcode)+r'\b',rest):return True
  # A complete public suite, city and state can omit ZIP on a shop site.
  # Both Google sources must independently supply the exact postal code.
  if official and ' unit ' in street and city and state and re.match(re.escape(city+' '+state)+r'(?!\s+\d{5}\b)\b',rest):return True
 return False
def same_location(a,b):
 return (a.get('state')==b.get('state') and norm(a.get('city'))==norm(b.get('city')) and
         str(a.get('zip_code',''))[:5]==str(b.get('zip_code',''))[:5] and
         bool(street_key(a)) and street_key(a)==street_key(b))
def exact_duplicate(app,row):
 return bool(company_labels(app['business_name']) & company_labels(row['business_name']) and
         phone(app['phone']) and phone(app['phone'])==phone(row['phone']) and host(app['website']) not in BLOCKED_HOSTS and host(app['website']) and
         host(app['website'])==host(row['website']) and same_location(app,row))
def mobile(app):return (app.get('details') or {}).get('mobile_service') is True
def review_capabilities(app):
 caps=app['install_capabilities']
 # An empty catch-all is not a service claim. Publish only the named categories.
 if len(caps)>1 and not (app.get('details',{}).get('other_service') or '').strip():
  return [c for c in caps if c!='other']
 return caps

class PageText(HTMLParser):
 def __init__(self):super().__init__();self.skip=0;self.parts=[];self.links=[]
 def handle_starttag(self,tag,attrs):
  if tag in ('script','style','noscript','template'):self.skip+=1
  d=dict(attrs)
  if tag=='a' and d.get('href'):self.links.append(d['href'])
 def handle_endtag(self,tag):
  if tag in ('script','style','noscript','template') and self.skip:self.skip-=1
 def handle_data(self,data):
  if not self.skip:self.parts.append(data)
def public_target(url,resolver=None):
 p=urlsplit(url)
 if p.scheme!='https' or not p.hostname or p.username or p.password or p.port not in (None,443):raise ValueError('unsafe_website')
 h=p.hostname.lower()
 if h.endswith(('.local','.internal','.localhost')) or any(h==x or h.endswith('.'+x) for x in BLOCKED_HOSTS):raise ValueError('shared_or_private_website')
 try:ipaddress.ip_address(h)
 except ValueError:pass
 else:raise ValueError('numeric_website_host')
 addresses={r[4][0] for r in (resolver or socket.getaddrinfo)(h,443,type=socket.SOCK_STREAM)}
 if not addresses or any(not ipaddress.ip_address(ip).is_global for ip in addresses):raise ValueError('private_website_address')
 return p,sorted(addresses)[0]
class PinnedHTTPS(http.client.HTTPSConnection):
 def __init__(self,hostname,ip):super().__init__(hostname,443,timeout=15,context=ssl.create_default_context());self.ip=ip
 def connect(self):self.sock=self._context.wrap_socket(socket.create_connection((self.ip,443),self.timeout),server_hostname=self.host)
def fetch_page(url,root):
 for _ in range(4):
  p,ip=public_target(url)
  if host(url)!=root:raise ValueError('offsite_redirect')
  con=PinnedHTTPS(p.hostname,ip)
  try:
   con.request('GET',urlunsplit(('','',p.path or '/',p.query,'')),headers={'User-Agent':'Vicrez-Installer-Verification/1.0','Accept':'text/html','Accept-Encoding':'identity'})
   r=con.getresponse()
   if r.status in (301,302,303,307,308):url=urljoin(url,r.getheader('Location',''));continue
   if r.status!=200 or 'text/html' not in (r.getheader('Content-Type') or ''):raise ValueError('website_unavailable')
   raw=r.read(2000001)
   if len(raw)>2000000:raise ValueError('website_too_large')
   parser=PageText();parser.feed(raw.decode('utf-8',errors='replace'))
   return {'url':url,'text':' '.join(' '.join(parser.parts).split())[:45000],
           'links':parser.links[:300],'sha256':hashlib.sha256(raw).hexdigest()}
  finally:con.close()
 raise ValueError('redirect_limit')
PAGE_HINTS={
 'vinyl-wrap':r'wrap|vehicle-graphics','ppf':r'paint-protection|ppf|clear-bra',
 'window-tint':r'tint','paint-bodywork':r'body|collision|paint-repair',
 'wheels-tires':r'tires?|wheels?','performance':r'performance|tuning|suspension-upgrade',
 'body-kits':r'body-kits?|widebody'}
def collect_pages(url,supporting_url=None,services=(),*,ownership=False):
 if url.startswith('http://'):url='https://'+url[7:]
 root=host(url);pages=[fetch_page(url,root)]
 links=[];seen={pages[0]['url'].rstrip('/'),url.rstrip('/')}
 claim_sources=set()
 def add(raw,priority):
  try:
   target=urljoin(pages[0]['url'],raw).split('#')[0]
   p=urlsplit(target)
   if p.scheme!='https' or p.username or p.password or p.port not in (None,443) or host(target)!=root or len(target)>650:return
   if re.search(r'logout|unsubscribe|checkout|reset.password|/admin|/account|/login|/delete',p.path,re.I):return
   if target.rstrip('/') in seen:return
   if ownership:
    # A claimant may replace a useful URL with the homepage. Reserve a slot
    # for each official source before repeated location, FAQ or contact links.
    path=p.path.rstrip('/').rsplit('/',1)[-1].lower().replace('_','-')
    source=re.fullmatch(r'(contact|privacy)(?:-[a-z0-9-]+|us|policy)?(?:\.(?:html?|php|aspx))?',path)
    if source and source[1] not in claim_sources:
     claim_sources.add(source[1])
     priority=min(priority,0)
   links.append((priority,target))
  except (TypeError,ValueError):return
 if supporting_url and host(supporting_url)==root:add(supporting_url,-1)
 # Prioritize one page per requested category, then contact and FAQ pages.
 first=set()
 for raw in pages[0]['links'][:300]:
  path=raw.split('?')[0].lower().replace('_','-')
  hits={k for k in services if k in PAGE_HINTS and re.search(PAGE_HINTS[k],path)}
  if ownership and 'privacy' in path:add(raw,2)
  elif hits-first:add(raw,0);first.update(hits)
  elif re.search(r'contact|location|faq',path):add(raw,1)
  elif hits or re.search(r'about|service',path):add(raw,2)
 # A bounded category-specific fallback for sites using JS navigation.
 for k in services:
  if k not in first and k in ('ppf','wheels-tires','vinyl-wrap','performance'):
   add({'ppf':'/paint-protection-film/','vinyl-wrap':'/vehicle-wraps/','wheels-tires':'/tires','performance':'/performance'}[k],0)
 add('/',2)
 tries=0
 for _,target in sorted(links,key=lambda v:v[0]):
  if len(pages)>=4 or tries>=5:break
  if target.rstrip('/') in seen:continue
  seen.add(target.rstrip('/'));tries+=1
  try:
   page=fetch_page(target,root)
   if page['url'].rstrip('/') not in {p['url'].rstrip('/') for p in pages}:pages.append(page)
  except (ValueError,OSError,http.client.HTTPException):pass
 return pages
def evidence_checks(app,ev):
 pages=ev.get('pages',[]);text=' '.join(p['text'] for p in pages);n=norm(text)
 published={phone(m[0]) for m in re.finditer(r'(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}',text)}
 place=ev.get('place') or {};geo=ev.get('location') or {}
 bname=norm(app['business_name'])
 same_place=bool(company_labels(app['business_name']) & company_labels(place.get('displayName',{}).get('text')))
 website=host(app['website']);site_name=bool(bname and (' '+bname+' ') in (' '+n+' '))
 # Camel-case business names also appear with spaces on official sites.
 if not site_name:site_name=any(len(key)>=5 and re.search(r'\b'+r'\s*'.join(key)+r'\b',norm(text)) for key in company_labels(app['business_name']))
 checks={
  'listing_consent':bool(app.get('consent_at') and app.get('consent_version')),
  'business_name_on_website':site_name,
  'business_phone_on_website':bool(phone(app['phone']) and phone(app['phone']) in published),
  'public_business_address':any(address_on_page(app,p['text'],official=bool(app.get('install_capabilities'))) for p in pages),
  'google_business_match':same_place and place.get('businessStatus')=='OPERATIONAL',
  'google_phone_match':bool(phone(app['phone']) and phone(app['phone'])==phone(place.get('nationalPhoneNumber'))),
  'google_website_match':bool(website and website not in BLOCKED_HOSTS and website==host(place.get('websiteUri',''))),
  'google_address_match':address_on_page(app,place.get('formattedAddress','')),
  'geocoded_full_address':geo.get('eligible') is True and all(isinstance(geo.get(k),(float,int)) and abs(geo[k])<=limit for k,limit in [('lat',90),('lng',180)]) and address_on_page(app,geo.get('formatted_address',''),geocode=True),
  'services_on_website':bool(review_capabilities(app)) and all(k in SERVICES and re.search(SERVICES[k],text,re.I) for k in review_capabilities(app)),
 }
 if mobile(app):
  for k in ('public_business_address','google_address_match','geocoded_full_address'):del checks[k]
  checks['mobile_area_consent']=not app.get('street_address') and not app.get('zip_code') and bool(re.fullmatch(r"[A-Za-z .'-]{2,70}",app.get('city','')))
  checks['mobile_on_maps']=place.get('pureServiceAreaBusiness') is True
  checks['mobile_on_site']=any(re.search(r'\b(?:mobile (?:auto|car|wrap|detail|install|tint|service|paint)|we come to you|on.site installation)',p['text'],re.I) and re.search(r'\b'+re.escape(norm(app['city']))+r'\b',norm(p['text'])) for p in pages)
 return checks
def ai_valid(result,pages,capabilities):
 if not isinstance(result,dict):return False
 if result.get('identity_supported') is not True or result.get('safe_public_address') is not True or result.get('contradictions')!=[]:return False
 if not isinstance(result.get('supported_services'),list) or not all(isinstance(x,str) for x in result['supported_services']) or not set(capabilities)<=set(result['supported_services']):return False
 refs=result.get('evidence')
 if not isinstance(refs,list) or not 2<=len(refs)<=3:return False
 if not all(isinstance(x,dict) for x in refs) or len({(str(x.get('url')),norm(x.get('quote'))) for x in refs})<2:return False
 for e in refs:
  if not isinstance(e,dict) or not isinstance(e.get('quote'),str) or not 15<=len(e['quote'])<=240:return False
  if not any(e.get('url')==p['url'] and norm(e['quote']) in norm(p['text']) for p in pages):return False
 return True
def decide(app,ev,duplicates):
 exact=[d for d in duplicates if exact_duplicate(app,d)]
 if len(exact)==1 and exact[0].get('slug'):return {'status':'rejected','reason':'already_listed','duplicate':{k:exact[0][k] for k in ['id','slug','business_name']}}
 if duplicates:return {'status':'needs_information','reason':'possible_duplicate','missing':['duplicate_confirmation']}
 checks=evidence_checks(app,ev);pages=ev.get('pages',[]);ai=ev.get('ai') or {}
 requested=review_capabilities(app);text=' '.join(p['text'] for p in pages)
 # Positive evidence of an unrelated business is essential. No failures,
 # missing pages, third-party directories or vague 'other' alone can reject.
 official=bool(pages and host(app['website']) and all(host(p['url'])==host(app['website']) for p in pages))
 if (requested==['other'] and official and checks['listing_consent'] and checks['business_name_on_website']
     and len(pages)>=2 and not checks['google_business_match'] and not checks['geocoded_full_address'] and ai.get('identity_supported') is False
     and re.search(r'\b(?:online assessment platform|assessment management system|exam management software)\b',text,re.I)
     and re.search(r'\b(?:psychometrics|universities|e.exams|educational institutions)\b',text,re.I)
     and not any(re.search(v,text,re.I) for v in SERVICES.values())):
  return {'status':'rejected','reason':'outside_installer_scope'}
 # An unclassified service may not establish installation eligibility by itself.
 supported=ai.get('supported_services') or []
 verified=[k for k in requested if k in SERVICES and k!='other' and k in supported and re.search(SERVICES[k],text,re.I)]
 remaining=[k for k in requested if k not in verified]
 checks['services_on_website']=bool(verified) and set(requested)<=set(SERVICES)
 checks['official_source']=official
 if not mobile(app) and (ev.get('place') or {}).get('pureServiceAreaBusiness') is True:
  checks['public_business_address']=False
 checks['ai_evidence_review']=ai_valid(ai,pages,verified)
 missing=[k for k,v in checks.items() if not v]
 return {'status':'needs_information' if missing else 'approved','reason':'evidence_incomplete' if missing else 'verified_public_business',
         'checks':checks,'missing':missing,'approved_capabilities':verified if not missing else [],
         'held_capabilities':remaining,'mobile_service':mobile(app)}
def group_inquiries(rows):
 groups=[]
 for r in sorted(rows,key=lambda x:x['submission_id']):
  key=(r['email'].strip().lower(),r['service'],r['vehicle_year'],norm(r['vehicle_make']),norm(r['vehicle_model']))
  found=next((g for g in reversed(groups) if g['key']==key and abs((utc(r['created_at'])-utc(g['rows'][0]['created_at'])).total_seconds())<=7*86400),None)
  if found:found['rows'].append(r)
  else:groups.append({'key':key,'rows':[r]})
 return groups
