module.exports = {
  apps: [
    {
      name: 'rappbot',              
      script: 'index.js',           
      watch: false,                 
      autorestart: true,            
      max_memory_restart: '500M',   
      restart_delay: 5000,          
      stop_exit_codes: [2],         
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};

