const createCatalogDurableSupabase = ({enabled=false,baseUrl,serviceKey,httpClient}={}) => {
  if (!enabled || !baseUrl || !serviceKey || !httpClient?.post) return null;
  const root=String(baseUrl).replace(/\/+$/,'');
  const headers={apikey:serviceKey,Authorization:'Bearer '+serviceKey,'Content-Type':'application/json'};
  const rpc=(name,args,signal)=>httpClient.post(root+'/rest/v1/rpc/'+name,args,{headers,signal,timeout:75});
  return {
    async get(key,{signal}={}) {
      const {data}=await rpc('reelbot_catalog_durable_get',{p_key:key},signal);
      return data && typeof data==='object' && !Array.isArray(data) ? data : null;
    },
    async putIfNewer(key,row,{signal}={}) {
      const {data}=await rpc('reelbot_catalog_durable_put',{
        p_key:key,p_status:row.status,p_observed_ms:row.observedAt,p_expiry_ms:row.expires,p_body:row.body,
      },signal);
      return data===true;
    },
  };
};
module.exports={createCatalogDurableSupabase};
