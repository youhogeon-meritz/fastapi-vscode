# FastAPI extension for Visual Studio Code (를 개조한 것)

## 원본 README
[fastapi/fastapi-vscode](https://github.com/fastapi/fastapi-vscode)

## 변경 사항
### Endpoint 추출 개선
* `include_router`가 다른 곳(외부 함수)에 존재해도 router들을 잘 인식하도록 함
* `include_router`의 prefix를 감지하도록 함
* 설정을 통해 url에서 `{변수명}` 꼴의 값을 치환할 수 있도록 함


### HTTP 요청 생성 기능
* endpoint 우클릭 메뉴에 `Open as HTTP` 추가
* `openapi.json` 을 읽고, 추가적인 정보를 HTTP 본문에 추가하도록 함
    * API 설명
    * query params
    * body