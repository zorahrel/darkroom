@echo off
cd /d C:\Users\zorah\panohead
call env.cmd
%PY% -c "p=r'3DDFA_V2\FaceBoxes\utils\nms_wrapper.py';s=open(p).read().replace('from .nms.cpu_nms import cpu_nms, cpu_soft_nms','from .nms.py_cpu_nms import py_cpu_nms as cpu_nms');open(p,'w').write(s)"
cd 3DDFA_V2
%PY% kps.py C:\Users\zorah\panohead\scan\frames
%PY% recrop_images.py -i data.pkl -j dataset.json --out_dir C:\Users\zorah\panohead\crop
dir /b C:\Users\zorah\panohead\crop
