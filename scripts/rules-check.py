import json,urllib.request,urllib.error,subprocess
base='http://localhost:8101'
def call(path,body=None,cookie=None):
 headers={'Origin':base,'Content-Type':'application/json'}
 if cookie:headers['Cookie']=cookie
 try:
  with urllib.request.urlopen(urllib.request.Request(base+'/api/'+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)) as r:return r.status,json.load(r),r.headers.get('Set-Cookie','').split(';')[0]
 except urllib.error.HTTPError as e:return e.code,json.load(e),''
def sql(query):subprocess.run(['docker','exec','bigtrout-db-1','psql','-U','bigtrout','-d','bigtrout_integration','-c',query],check=True,stdout=subprocess.DEVNULL)
status,_,cookie=call('login',{'name':'odessa','password':'UniqueTestingPasswordOnly'});assert status==200
sql("UPDATE users SET rules_version='prior-version' WHERE name_key='odessa'")
assert call('pond',cookie=cookie)[1]['needsRulesAcceptance'] is True
import uuid
entry={'requestId':str(uuid.uuid4()),'data':{'type':'fee','amount':'1','note':'rules test'}}
assert call('events',entry,cookie)[0]==409
rules=call('rules')[1]
assert call('accept-rules',{'acceptedRules':False,'rulesVersion':rules['version']},cookie)[0]==400
assert call('accept-rules',{'acceptedRules':True,'rulesVersion':'outdated'},cookie)[0]==400
assert call('accept-rules',{'acceptedRules':True,'rulesVersion':rules['version']},cookie)[0]==200
assert call('pond',cookie=cookie)[1]['needsRulesAcceptance'] is False
assert call('tax',{'amount':'10','alreadyDeducted':'0','evidence':'Not yet competition deadline'},cookie)[0]==403
assert call('market-status',cookie=cookie)[1]['alpacaConfigured'] is True
# Leave this fixture requiring agreement so the browser can verify the updated rules dialog.
sql("UPDATE users SET rules_version='prior-version' WHERE name_key='odessa'")
print('Updated rules block writes until re-agreed; invalid/stale consent rejected; tax submissions blocked before roundup; Alpaca configured')
