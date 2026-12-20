#!/usr/bin/env python3
"""Generate a ThemeDeck Application-Colors snippet for LibreOffice.

Usage: libreoffice_theme.py BG FG ACCENT RAISED BORDER > snippet.xcu
The snippet is a ColorScheme node inserted into registrymodifications.xcu
before </oor:items> (the same mechanism dracula/catppuccin themes use).
"""
import sys


def dec(hex_color):
    h = hex_color.lstrip('#')
    return int(h[0:2], 16) * 65536 + int(h[2:4], 16) * 256 + int(h[4:6], 16)


def main(argv):
    if len(argv) != 6:
        return 1
    bg, fg, accent, raised, border = argv[1:6]
    # UI colours follow the palette; document/page background stays white.
    colors = {
        'AppBackground': bg,
        'FontColor': fg,
        'DocColor': '#FFFFFF',
        'Links': accent,
        'LinksVisited': accent,
        'Shadow': border,
        'DocBoundaries': border,
        'TableBoundaries': border,
        'ObjectBoundaries': border,
        'WriterFieldShadings': raised,
        'WriterSectionBoundaries': border,
        'WriterHeaderFooterMark': border,
        'WriterPageBreaks': border,
        'WriterIdxShadings': raised,
        'WriterTextGrid': border,
        'WriterDirectCursor': accent,
        'WriterScriptIndicator': accent,
        'CalcGrid': border,
        'CalcText': fg,
        'CalcValue': fg,
        'CalcFormula': fg,
        'CalcPageBreak': border,
        'CalcPageBreakManual': border,
        'CalcPageBreakAutomatic': border,
        'CalcDetective': border,
        'CalcDetectiveError': accent,
        'CalcNotesBackground': raised,
        'CalcProtectedBackground': raised,
        'DrawGrid': border,
        'HTMLSGML': accent,
        'HTMLComment': border,
        'HTMLKeyword': fg,
        'HTMLUnknown': fg,
        'BASICError': accent,
        'BASICNumber': fg,
        'BASICString': fg,
        'BASICComment': border,
        'BASICKeyword': accent,
        'BASICOperator': fg,
        'BASICIdentifier': fg,
        'SQLNumber': fg,
        'SQLString': fg,
        'SQLComment': border,
        'SQLKeyword': accent,
        'SQLOperator': fg,
        'SQLIdentifier': fg,
        'SQLParameter': accent,
        'SmartTags': accent,
        'Spell': accent,
    }
    parts = ['<item oor:path="/org.openoffice.Office.UI/ColorScheme/ColorSchemes">'
             '<node oor:name="ThemeDeck" oor:op="replace">']
    for name, hexv in colors.items():
        parts.append(
            '<node oor:name="%s"><prop oor:name="Color" oor:op="fuse">'
            '<value>%d</value></prop></node>' % (name, dec(hexv)))
    parts.append('</node></item>')
    parts.append('<item oor:path="/org.openoffice.Office.UI/ColorScheme">'
                 '<prop oor:name="CurrentColorScheme" oor:op="fuse">'
                 '<value>ThemeDeck</value></prop></item>')
    print(''.join(parts))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
