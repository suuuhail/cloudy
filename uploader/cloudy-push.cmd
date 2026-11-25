@echo off
rem cloudy-push: hands a finished clip batch to Cloudy. Runs with the app's own tools (npm install in app\ once).
"%~dp0..\app\node_modules\.bin\tsx.cmd" "%~dp0src\cli.ts" %*
