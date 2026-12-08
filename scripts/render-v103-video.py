"""Caption real Chrome screencasts. Never synthesize application results."""
from pathlib import Path
import subprocess,json
from PIL import Image,ImageDraw,ImageFont
out=Path('artifacts/linkedin-demo-v103');ff='/opt/homebrew/bin/ffmpeg';probe='/opt/homebrew/bin/ffprobe';font='/System/Library/Fonts/Helvetica.ttc'
scenes=[('01-home',10,'Browser Test Recorder 1.0.3 | Local document workflow'),('02-create',14,'Create, save and search a fictional document | Recording is active'),('03-edit-upload',14,'Edit the document and upload a runtime attachment | Local server confirms receipt'),('04-record-replay',22,'Real recorded workflow replay | Time-compressed where needed'),('05-download',12,'Recorded download link | Chrome completion and non-empty metadata; not content proof'),('06-deliberate-failure',12,'Deliberately wrong filename | Genuine failure result (held frame)'),('07-generated-playwright',10,'Generated Playwright TypeScript | Native waiter registered before click'),('07b-execution-output',8,'Actual Playwright runner output | Includes local TXT content assertion'),('08-html-report',18,'Offline HTML report | Extension checks metadata; local Playwright can check content')]
segments=[]
for name,duration,caption in scenes:
 src=out/(name+'.webm');packets=json.loads(subprocess.check_output([probe,'-v','quiet','-show_entries','packet=pts_time,duration_time','-of','json',str(src)]))['packets'];actual=max(float(p.get('pts_time',0))+float(p.get('duration_time',0)) for p in packets);speed=min(1,duration/actual)
 img=Image.new('RGBA',(1920,1080));draw=ImageDraw.Draw(img);draw.rectangle((0,978,1920,1080),fill=(15,23,42,242));draw.text((32,990),caption,font=ImageFont.truetype(font,26),fill='white');draw.text((32,1030),'Isolated demo profile. Download permission pre-granted for capture; production approval prompt not shown.',font=ImageFont.truetype(font,22),fill='white');overlay=out/(name+'-caption.png');img.save(overlay)
 dest=out/(name+'-edited.mp4');inputs=(['-loop','1','-framerate','30','-i',str(out/(name+'.png'))] if name=='06-deliberate-failure' else ['-i',str(src)])+['-loop','1','-i',str(overlay)]
 if name=='06-deliberate-failure':speed=1
 vf=f"[0:v]setpts={speed}*PTS,fps=30,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration={duration}[base];[base][1:v]overlay=0:0[captioned]"
 if name=='08-html-report':
  card=Image.new('RGBA',(1920,1080));d=ImageDraw.Draw(card);d.rectangle((270,270,1650,680),fill=(255,255,255,250))
  for i,t in enumerate(['Browser Test Recorder 1.0.3','Recorded actions. Real outcomes.','Local demo | Private download beta | No store submission']):d.text((330,340+i*90),t,font=ImageFont.truetype(font,38 if i<2 else 30),fill=(15,23,42,255))
  closing=out/'closing.png';card.save(closing);inputs+=['-loop','1','-i',str(closing)];vf+=";[captioned][2:v]overlay=0:0:enable='gte(t,14)'[final]";label='[final]'
 else:label='[captioned]'
 subprocess.run([ff,'-y','-v','error',*inputs,'-filter_complex',vf,'-map',label,'-t',str(duration),'-an','-c:v','libx264','-crf','18','-preset','fast','-pix_fmt','yuv420p','-r','30',str(dest)],check=True);segments.append(dest)
concat=out/'concat.txt';concat.write_text('\n'.join("file '"+p.name+"'" for p in segments)+'\n');subprocess.run([ff,'-y','-v','error','-f','concat','-safe','0','-i',str(concat),'-c','copy','-movflags','+faststart',str(out/'advanced-demo.mp4')],check=True)
subprocess.run([probe,'-v','quiet','-show_format','-show_streams','-of','json',str(out/'advanced-demo.mp4')],stdout=(out/'video-metadata.json').open('w'),check=True)
print('Assembled 120 seconds of real Chrome footage. No execution state was created in editing.')
