require('dotenv').config({path:require('path').join(__dirname,'../.env'),quiet:true});
const {spawn}=require('node:child_process');
const origin=require('../config/stripe').baseUrl();
if(!origin.startsWith('https://'))throw new Error('Set APP_BASE_URL in .env to your ngrok HTTPS domain first.');
const tunnel=spawn('ngrok',['http','http://127.0.0.1:3000','--url='+origin],{windowsHide:true,stdio:'inherit'});
tunnel.on('error',()=>{console.error('Unable to launch ngrok. Check the installation and authtoken.');process.exitCode=1;});
tunnel.on('exit',code=>{process.exitCode=code || 0;});
process.on('SIGINT',()=>tunnel.kill());
process.on('SIGTERM',()=>tunnel.kill());
