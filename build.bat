@echo off
cd /d "%~dp0"
"%SystemRoot%\System32\tar.exe" -acf everything-pdf.zip manifest.json bootstrap.js settings.xhtml icon.svg es.exe THIRD-PARTY.txt && move /y everything-pdf.zip everything-pdf.xpi
pause
