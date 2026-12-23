"""One-off directory location recovery. No scheduled or unbounded lookups."""
import re, math
from rules import phone,host,address_on_page,street_key,company_labels, norm
import requests

def guard(row):
    if row.get('held') or row.get('google_status') not in (None,'','OPERATIONAL'):
        return 'review_in_progress'
    fields=' '.join(str(row.get(k) or '') for k in ('business_name','street_address','shop_type','google_types','owner_details'))
    if re.search(r'\b(mobile|traveling|residential|address withheld|private|virtual|service.area|apartment|apt|home.based|house|po box|p\.o\. box|mailbox|by appointment only|do not publish|residence)\b|mobile_service|hide_address|city_only|service_area',fields,re.I):
        return 'private_or_mobile'
    street=street_key(row)
    if (not re.match(r'^\d+\s+\S',street) or not row['city'] or not re.fullmatch('[A-Z]{2}',row['state'] or '')
        or not re.fullmatch(r'(?!00000)\d{5}(-\d{4})?',row['zip_code'] or '') or street.split()[0]==row['zip_code'][:5]):
        return 'address_review'
    if not phone(row['phone']) and not host(row['website']):
        return 'no_identifier'
    return ''

def places(row,key):
    addr=row['street_address']
    if not address_on_page(row,addr):
        addr+=', '+', '.join(str(row[k]) for k in ('city','state','zip_code'))
    r=requests.post('https://places.googleapis.com/v1/places:searchText',headers={'X-Goog-Api-Key':key,
        'X-Goog-FieldMask':'places.id,places.displayName,places.formattedAddress,places.businessStatus,places.nationalPhoneNumber,places.websiteUri,places.location,places.types,places.pureServiceAreaBusiness'},
        json={'textQuery':row['business_name']+', '+addr,'pageSize':3,'regionCode':'US','languageCode':'en','includePureServiceAreaBusinesses':False},timeout=15)
    if not r.ok:raise RuntimeError('places_http_'+str(r.status_code))
    return r.json().get('places',[])

def match(row,results):
    matches=[]
    for p in results:
        names=company_labels(row['business_name']) & company_labels(p.get('displayName',{}).get('text'))
        web=host(row['website'])
        number=phone(row['phone'])
        same_phone=number and number==phone(p.get('nationalPhoneNumber'))
        same_web=web and web==host(p.get('websiteUri',''))
        if not p.get('id') or p.get('businessStatus')!='OPERATIONAL' or p.get('pureServiceAreaBusiness'):continue
        if row.get('google_place_id') and row['google_place_id']!=p['id']:continue
        if not names or not (same_phone or same_web):continue
        if number and p.get('nationalPhoneNumber') and not same_phone:continue
        if not address_on_page(row,p.get('formattedAddress')):continue
        matches.append(p)
    return matches[0] if len(matches)==1 else None

def point(row,results,checked):
    reason=guard(row)
    if reason:return reason,None
    p=match(row,results)
    if not p:return 'no_unique_match',None
    if re.search(r'\b(mobile|private|residential|apartment)\b',norm(p['displayName']['text'])):return 'private_or_mobile',None
    return storefront(p,checked,'Google Places exact storefront match')

def storefront(p,checked,source):
    types=set(p.get('types') or [])
    if types.intersection({'housing_complex','apartment_building','residential_building','lodging','apartment_complex','post_office','premise','subpremise','real_estate_agency','storage'}):return 'address_review',None
    if not types.intersection({'car_repair','car_wash','auto_parts_store','car_dealer','tire_shop','store','manufacturer','wholesaler','supplier','electronics_store','car_accessories_store'}):
        return 'storefront_unconfirmed',None
    loc=p.get('location',{})
    lat,lng=loc.get('latitude'),loc.get('longitude')
    if not all(isinstance(n,(float,int)) and math.isfinite(n) for n in (lat,lng)) or not (18<=lat<=72 and -180<=lng<=-65):
        return 'invalid_point',None
    return 'verified',dict(lat=lat,lng=lng,formatted_address=p['formattedAddress'],place_id=p['id'],
        precision='BUSINESS_LOCATION',source=source,eligible=True,checked_at=checked)
