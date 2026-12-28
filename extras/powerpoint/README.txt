MCP-A extra: PowerPoint
=======================
ppt-mcp 3.2.0 (https://github.com/ykuwai/ppt-mcp, MIT licence - see
python\Lib\site-packages\ppt_mcp-3.2.0.dist-info) with an embedded Python 3.12
(https://www.python.org, PSF licence - see python\LICENSE.txt).

MCP-A downloads this package the first time the agent uses a PowerPoint tool and
starts it with:  python\python.exe -c "from src.server import main; main()"
It drives YOUR installed Microsoft PowerPoint (Windows, COM). Nothing else on the PC
is changed; delete this folder to remove it (it is downloaded again when needed).
Package versions: extras\powerpoint\requirements.txt in the MCP-A repo (pinned with hashes).
