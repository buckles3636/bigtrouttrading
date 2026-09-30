export function validateEnvironment(env:NodeJS.ProcessEnv){
 const sandbox=env.APP_ENV==='sandbox';
 if(sandbox){
  const url=new URL(env.DATABASE_URL||'');
  if(url.pathname!=='/bigtrout_dev')throw new Error('Sandbox must use its isolated bigtrout_dev database');
 }
 return {sandbox,cookieName:sandbox?'trout_sandbox_session':'trout_session',cookiePath:sandbox?'/dev':'/'};
}
export const environment=validateEnvironment(process.env);
