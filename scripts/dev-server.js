'use strict';

/**
 * Local TizenBrew Simulator / Dev Server
 * Starts the TizenBrew background service (http://127.0.0.1:8890)
 * and serves app/ at http://127.0.0.1:8081/app/index.html.
 */

var http = require('http');
var fs = require('fs');
var path = require('path');

var APP_ROOT = path.resolve(__dirname, '..', 'app');
var WEB_PORT = parseInt(process.env.PORT || '8081', 10);

// Boot the TizenBrew Node.js background service on :8890
require('../service/index.js');

var MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

var webServer = http.createServer(function (req, res) {
  var reqPath = (req.url || '/').split('?')[0];
  if (reqPath === '/' || reqPath === '/app' || reqPath === '/app/') {
    reqPath = '/index.html';
  } else if (reqPath.indexOf('/app/') === 0) {
    reqPath = reqPath.substring(4);
  }

  var safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  var fullPath = path.join(APP_ROOT, safePath);
  if (fullPath.indexOf(APP_ROOT) !== 0) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, function (err, data) {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found: ' + reqPath);
      return;
    }
    var ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

webServer.listen(WEB_PORT, '127.0.0.1', function () {
  console.log('[Dev Server] CloudStream TV UI: http://127.0.0.1:' + WEB_PORT + '/index.html');
});
